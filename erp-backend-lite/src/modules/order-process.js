// 订单处理(2026-08,个人自发货模式)
// 管理采购订单(1688/拼多多/淘宝)与 Ozon FBS 订单的关联
// 设计文档: docs/采购订单-Ozon订单关联管理-功能设计.md
//
// 路由:
//   GET  /admin/api/order-process/tabs            Tab 计数(待采购/待入库/待打单/待发运/交运中/集运中/已签收/已成功/已取消/已退货/已搁置)
//   GET  /admin/api/order-process/list            包裹分页列表(tab+筛选+关键词)
//   GET  /admin/api/order-process/detail/:id      包裹详情(产品行+采购关联+轨迹)
//   GET  /admin/api/order-process/purchase/lookup 查询采购单已关联包裹(拼单提示)
//   POST /admin/api/order-process/purchase        提交采购信息(模式B:金额+国内快递单号)
//   POST /admin/api/order-process/unlink          取消采购关联(冲回金额)
//   POST /admin/api/order-process/ignore          搁置/恢复包裹
//   POST /admin/api/order-process/print-label     标记已打印面单(打单:待打单→待发运;交运:待发运→交运中)
//   POST /admin/api/order-process/ship            入库(Ozon /v4/posting/fbs/ship 搜集订单,不拆分;仅待入库可操作)
//   POST /admin/api/order-process/scan-ship/submit   扫描打单:提交重量(权威状态校验,仅 wait_dispatch 落库)
//   POST /admin/api/order-process/scan-ship/correct-weight  扫描打单:交运后更正重量(仅更新 weight)
//   GET  /admin/api/order-process/scan-ship/records  扫描打单:打单记录(今日/昨日,北京时间日界)
//   POST /admin/api/order-process/sync-run        手动触发 Ozon 订单增量同步(双接口)
//   POST /admin/api/order-process/sync-all-list  手动触发 /v4/posting/fbs/list 全量同步
//   GET  /admin/api/order-process/sync-status    各店铺最近同步状态
//   GET  /admin/api/order-process/sync-progress  实时同步进度(店铺数/已处理/已拉订单数)
import { Router } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { db } from '../db/index.js';
import { ok } from '../utils/response.js';
import { logOrderAction } from '../utils/order-log.js';
import logger from '../middleware/log.js';
import config from '../config/index.js';
import { orderPackageDao } from '../db/dao/sqlite/order-daos.js';
import { upsertMiaoshouOrders, listMiaoshouPackages, countMiaoshouTabs, getMiaoshouPackageDetail } from '../db/dao/sqlite/miaoshou-dao.js';
import { runOrderSyncNow, runSyncAllList, runAccrualSync, syncSinglePackage, isSyncing, getSyncProgress, clearSyncProgress } from '../services/order-sync.js';
import { triggerPurchaseLogisticsSync, getPurchaseLogisticsStatus, syncPurchaseLogisticsForPackage } from '../services/purchase-logistics-poller.js';
import {
  packageLabel,
  postingFbsGet,
  postingFbsGetByBarcode,
  postingFbsShip,
  postingFbsUnfulfilledList,
  productInfoList,
  productInfoListBySku,
  productStocks,
  deliveryMethodList,
  carriageDeliveryList,
  carriageCreate,
  carriageGet,
  carriageApprove,
  carriageSetPostings,
  carriageCancel,
  carriageCourierContactSet,
  carriageCourierContactGet,
  carriagePostingList,
} from '../services/ozon-opi.js';
import {
  getOrFetchUnfulfilled,
  getOrFetchCarriagePostings,
  getCachedCarriagePostings,
  invalidateCarriageCandidateCaches,
  warmUnfulfilledCache,
} from '../services/carriage-candidate-cache.js';
import { upsertCarriageHistory, updateCarriageHistoryJson } from '../services/carriage-history-sync.js';
import { ApiError, ErrorCode } from '../utils/error-codes.js';
import { notifyPostingEvent } from '../services/webhook/feishu-notify.js';
import { translateCancelReason } from '../services/cancel-reason-i18n.js';
import { getWaybill, setWaybill } from '../services/waybill-cache.js';
import { extractWaybillBarcodes } from '../services/waybill-barcode.js';
import { upsertPostingBarcode, findPostingByBarcode, missingBarcodePostings } from '../db/dao/sqlite/label-barcode-daos.js';
import {
  syncCarriagePostings,
  upsertCarriagePostingRow,
  markCarriageRemoved,
  getCarriagePostingRows,
  addManualCarriagePosting,
  removeManualCarriagePosting,
} from '../db/dao/sqlite/carriage-posting-dao.js';
import { getAccrualsByPackageIds, getAccrualTypeSumsByPackageIds, getRubCnyRate, setRubCnyRate, getBydayStats, getSettledEligiblePackageIds } from '../db/dao/sqlite/accrual-dao.js';
import { stripImageSizeSuffix, imageCacheUrlFor, ensureImageCached } from '../services/order-image-cache.js';
import { attachPostingProductImages } from '../services/posting-image.js';
import { runAccrualByDaySync } from '../services/accrual-byday-sync.js';
import * as supplierProductsService from '../services/supplier-products.js';
import { getPendingExportState } from '../db/dao/sqlite/purchase-sync-dao.js';
import {
  DELIVERY_BASE_CNY,
  DELIVERY_PER_G_CNY,
  estimateDeliveryCny,
  estimateProfit,
  estimateOglElectronicFeeCny,
  isOglDelivery,
} from '../services/profit-estimator.js';
import { deriveOglWeight, getOglGroup, analyzeOglSplit } from '../services/ogl-freight.js';
// 采购单自动补全用平台搜索(跨账号,按单号拉订单详情含 goods)
import { searchAliOrder } from './platform-orders.js';
import { searchPddOrder } from '../services/platform-orders/adapters/pdd.js';
import { searchTaobaoOrder } from '../services/platform-orders/adapters/taobao.js';
import { searchXianyuOrder } from '../services/platform-orders/adapters/xianyu.js';

const router = Router();

// ── 订单写操作通用日志(2026-11):为未单独埋点的订单写接口统一落 op_order_log ──
// ship(已单独埋点)与 logs(安卓上报)排除;成功记 success,失败记 failed+响应 message。
// 通过拦截 res.json 捕获响应体中的错误信息,不影响正常响应。
const ORDER_WRITE_ACTIONS = [
  [/^\/admin\/api\/order-process\/purchase$/, 'purchase', '采购', '提交采购'],
  [/^\/admin\/api\/order-process\/purchase-alloc$/, 'purchase_alloc', '采购分摊', '更新采购分摊'],
  [/^\/admin\/api\/order-process\/purchase-logistics$/, 'purchase_logistics', '采购物流', '更新采购物流'],
  [/^\/admin\/api\/order-process\/purchase\/clear$/, 'purchase_clear', '清空采购', '清空采购信息'],
  [/^\/admin\/api\/order-process\/unlink$/, 'unlink', '解除关联', '解除采购关联'],
  [/^\/admin\/api\/order-process\/revert$/, 'revert', '退回待处理', '退回待处理'],
  [/^\/admin\/api\/order-process\/ignore$/, 'ignore', '搁置', '搁置/恢复订单'],
  [/^\/admin\/api\/order-process\/package-meta$/, 'package_meta', '备注/标签', '更新备注/标签'],
  [/^\/admin\/api\/order-process\/print-label$/, 'print_label', '打印面单', '打印面单'],
  [/^\/admin\/api\/order-process\/package-label$/, 'package_label', '面单', '打印面单'],
  [/^\/admin\/api\/order-process\/sync-package$/, 'sync_package', '同步', '手动同步订单'],
  [/^\/admin\/api\/order-process\/detail\/\d+\/stock$/, 'stock_update', '库存修改', '修改订单商品库存'],
  [/^\/admin\/api\/order-process\/scan-ship\/submit$/, 'scan_ship_submit', '扫描打单', '扫描打单提交'],
  [/^\/admin\/api\/order-process\/scan-ship\/correct-weight$/, 'correct_weight', '更正重量', '更正重量'],
  [/^\/admin\/api\/order-process\/carriage\/create$/, 'carriage_create', '创建发运', '创建发运'],
  [/^\/admin\/api\/order-process\/carriage\/approve$/, 'carriage_approve', '确认发运', '确认发运'],
  [/^\/admin\/api\/order-process\/carriage\/set-postings$/, 'carriage_set_postings', '设置货件', '设置发运货件'],
  [/^\/admin\/api\/order-process\/carriage\/mixed\/add$/, 'carriage_mixed_add', '混装加入', '混装加入货件'],
  [/^\/admin\/api\/order-process\/carriage\/mixed\/remove$/, 'carriage_mixed_remove', '混装移除', '混装移除货件'],
  [/^\/admin\/api\/order-process\/carriage\/cancel$/, 'carriage_cancel', '取消发运', '取消发运'],
  [/^\/admin\/api\/order-process\/carriage\/courier-contact\/set$/, 'courier_contact_set', '快递员联系', '保存快递员联系方式'],
];

function resolveOrderWriteAction(path) {
  for (const [re, action, actionName, successText] of ORDER_WRITE_ACTIONS) {
    if (re.test(path)) return { action, actionName, successText };
  }
  return null;
}

function orderWriteLog(req, res, next) {
  if (!['POST', 'PUT', 'DELETE'].includes(req.method)) return next();
  const m = resolveOrderWriteAction(req.path);
  if (!m) return next();
  if (req.path === '/admin/api/order-process/ship' || req.path === '/admin/api/order-process/logs') return next();
  const origJson = res.json.bind(res);
  let respBody = null;
  res.json = (body) => { respBody = body; return origJson(body); };
  res.on('finish', () => {
    try {
      if (res._orderWriteLogged) return;
      res._orderWriteLogged = true;
      const b = req.body || {};
      let packageId = b.packageId ?? b.id ?? null;
      const mStock = /^\/admin\/api\/order-process\/detail\/(\d+)\/stock$/.exec(req.path);
      if (mStock && packageId == null) packageId = Number(mStock[1]);
      const postingNumber = b.postingNumber
        || (Array.isArray(b.postingNumbers) ? b.postingNumbers.join(',') : null)
        || null;
      const isErr = res.statusCode >= 400;
      const msg = respBody && typeof respBody === 'object' ? (respBody.message || null) : null;
      logOrderAction({
        packageId,
        postingNumber,
        storeId: b.storeId || null,
        action: m.action,
        actionName: m.actionName,
        result: isErr ? 'failed' : 'success',
        message: msg || (isErr ? `HTTP ${res.statusCode}` : m.successText),
        source: 'web',
      });
    } catch (e) {
      // 日志写入失败不影响业务响应
    }
  });
  next();
}

router.use(orderWriteLog);

// 预估佣金率/国际配送公式常量已抽取至 services/profit-estimator.js(2026-09-18,与价格管理页单点维护)
// 预估佣金率 16%(实测 payout/commission 未妥投恒为 0,需自算;对齐妙手"平台佣金 XX 估"口径)
// 国际配送费公式:delivery_cny = 3.37 + 0.0281 × weight_g(对齐 Ozon type 67)

// 解析 RUB→CNY 汇率(app_config 优先,.env 兜底)
function resolveRubCnyRate() {
  const fromConfig = getRubCnyRate();
  if (fromConfig) return fromConfig;
  if (config.rubCnyRateFallback > 0) {
    return { rate: config.rubCnyRateFallback, updatedAt: null, source: 'env' };
  }
  return null;
}

// ── 面单条码解析(2026-10-25,扫描打单扫码支持)───────────────────────────
// 扫码可能输入:采购快递单号/货件号(现有 7 字段直接命中)/面单条码(走本解析)
// 本地 op_posting_barcode 映射表优先,Ozon /v2/posting/fbs/get-by-barcode 在线兜底。

// 在线反查:条码 → 货件号,并回填本地映射表(多店铺按序尝试)
async function resolveBarcodeOnline(barcode, storeId) {
  const stores = (config.loadStores() || []).filter((s) => !storeId || s.id === storeId);
  for (const store of stores) {
    try {
      const r = await postingFbsGetByBarcode(store, barcode);
      const postingNumber = r?.result?.posting_number;
      if (postingNumber) {
        upsertPostingBarcode({
          storeId: store.id,
          postingNumber,
          lowerBarcode: barcode,
          fetchedAt: new Date().toISOString(),
        });
        return { postingNumber, storeId: store.id };
      }
    } catch (e) {
      // Ozon 对不存在的条码返回非 2xx(ozon-opi call 已记录 warn),这里仅记录意外错误
      const httpStatus = e?.details?.httpStatus;
      if (!(e instanceof ApiError) || !(httpStatus >= 400 && httpStatus < 500)) {
        logger.warn({ err: e?.message, store: store.id, barcode }, '[scan-barcode] get-by-barcode 查询异常');
      }
    }
  }
  return null;
}

// 扫码条码解析:本地映射优先,在线兜底
async function resolveBarcodeForList(barcode, storeId) {
  const local = findPostingByBarcode({ storeId: storeId || undefined, barcode });
  if (local) return { postingNumber: local.postingNumber, storeId: local.storeId };
  return resolveBarcodeOnline(barcode, storeId);
}

// 打印面单后回填条码映射(幂等;条码数与货件一致按索引 zip,不一致则逐条码在线反查归属)
async function backfillPostingBarcodes(storeId, postingNumbers, pdfBuffer) {
  const barcodes = await extractWaybillBarcodes(pdfBuffer);
  if (!barcodes.length) return 0;
  const now = new Date().toISOString();
  let filled = 0;
  if (barcodes.length === postingNumbers.length) {
    for (let i = 0; i < postingNumbers.length; i++) {
      const bc = barcodes[i];
      if (!bc) continue;
      upsertPostingBarcode({ storeId, postingNumber: postingNumbers[i], lowerBarcode: bc, fetchedAt: now });
      filled++;
    }
  } else {
    // 多页/少页:不按索引猜,逐条码在线反查归属
    for (const bc of barcodes) {
      if (!bc) continue;
      const resolved = await resolveBarcodeOnline(bc, storeId);
      if (resolved) filled++;
    }
  }
  return filled;
}

// 包裹列表响应富化(列表页/扫描打单共用:产品行 + 采购关联 + 应计 + 重量 + 利润)
function enrichListData(data) {
  const orderIds = data.packages.map((p) => p.ozonOrderId);
  const items = orderPackageDao.getItemsByOrderIds(orderIds);
  const pkgIds = data.packages.map((p) => p.id);
  const { links } = orderPackageDao.getPurchasesByPackageIds(pkgIds);
  const rateInfo = resolveRubCnyRate();
  const accrualMap = buildAccrualBreakdown(
    data.packages,
    getAccrualTypeSumsByPackageIds(pkgIds),
    rateInfo?.rate
  );
  const weightMap = orderPackageDao.getWeightsByPackageIds(pkgIds);
  const itemsByOrder = new Map();
  for (const it of items) {
    if (!itemsByOrder.has(it.ozonOrderId)) itemsByOrder.set(it.ozonOrderId, []);
    itemsByOrder.get(it.ozonOrderId).push(it);
  }
  const linksByPkg = new Map();
  for (const l of links) {
    if (!linksByPkg.has(l.packageId)) linksByPkg.set(l.packageId, []);
    linksByPkg.get(l.packageId).push(l);
  }
  for (const pkg of data.packages) {
    pkg.items = itemsByOrder.get(pkg.ozonOrderId) || [];
    pkg.purchaseLinks = linksByPkg.get(pkg.id) || [];
    pkg.cancelReasonCn = translateCancelReason(pkg.cancelReason); // 取消原因中文(未收录原样返回)
    if (accrualMap.has(pkg.id)) pkg.accrual = accrualMap.get(pkg.id);
    if (weightMap.has(pkg.id)) {
      const w = weightMap.get(pkg.id);
      pkg.weightG = w.weightG;
      pkg.weightSource = w.source;
      pkg.ozonWeightG = w.ozonWeightG ?? null;
      pkg.systemWeightG = w.systemWeightG ?? null;
    } else {
      pkg.ozonWeightG = null;
      pkg.systemWeightG = null;
    }
    pkg.profit = computeProfit(pkg, pkg.operateStatus === 'cancelled', rateInfo?.rate);
    // OGL 拆包分析(2026-11):同 SKU 多件订单提示拆包省钱(列表徽标+详情公式共用)
    pkg.splitAnalysis = analyzeOglSplit({
      tplIntegrationType: pkg.tplIntegrationType,
      orderAmountCny: Number(pkg.orderAmount) || 0,
      weightG: pkg.weightG,
      multiSku: pkg.items.length !== 1,
      unitQuantity: pkg.items.length === 1 ? pkg.items[0].quantity : undefined,
      unitPriceCny: pkg.items.length === 1 ? Number(pkg.items[0].price) : undefined,
      operateStatus: pkg.operateStatus,
      rubCnyRate: rateInfo?.rate,
    });
  }
  data.rubRate = rateInfo;
  // 机器名(2026-10-16 多机部署):供安卓差集兜底通知展示来源
  data.machineName = config.machineName;
  return data;
}

// 应计类型分组常量(列表金额列拆分:销售佣金/国际配送/其它[含代理佣金])
const TYPE_AGENT_FEE = 66;   // RfbsGlobalAgentFee 代理佣金(2026-09-18 起并入其它费用展示)
const TYPE_SALE_FEE = 69;    // SaleCommission 销售佣金
const TYPE_DELIVERY = 67;    // RfbsGlobalDelivery 非 OGL 国际配送
const TYPE_OGL_DELIVERY = 100; // OzonGlobalLogisticsDelivery OGL 国际配送(2026-12-14)

/** 为一批包裹构建应计 CNY 分组(列表行注入 pkg.accrual)
 *  typeSums: getAccrualTypeSumsByPackageIds 结果(RUB)
 *  返回 Map<packageId, accrual>;accrual.totalRub 为 null 的包裹不入 Map(拉过但空)
 *  结构: { rate, saleFee, agentFee, delivery, others, total, sale, payout,  // CNY
 *          saleFeeRub, agentFeeRub, deliveryRub, othersRub, totalRub, saleRub,  // RUB 原值(悬浮展示)
 *          derivedWeight }                                          // 由实际配送费反推的重量(g)
 */
function buildAccrualBreakdown(packages, typeSums, rate) {
  const byPkg = new Map();
  for (const t of typeSums) {
    if (!byPkg.has(t.packageId)) byPkg.set(t.packageId, new Map());
    byPkg.get(t.packageId).set(t.typeId, t.sum);
  }
  const round2 = (n) => Math.round(n * 100) / 100;
  const out = new Map();
  // 终态门槛(2026-09-24):by-day 主源下在途订单早期即产生 Acquiring 等费用,
  // accrual_total 非空但收入侧(POSTING)未生成 → payout≈纯负费用,利润≈-采购严重失真
  // (postings 时代只对终态订单拉应计故无此问题)。仅签收/取消包裹走真实口径。
  const eligible = getSettledEligiblePackageIds(packages.map((p) => p.id));
  for (const pkg of packages) {
    if (pkg.accrualTotal == null || !rate) continue;
    if (!eligible.has(pkg.id)) continue;
    const m = byPkg.get(pkg.id) || new Map();
    const agentRub = m.get(TYPE_AGENT_FEE) || 0;
    const saleFeeRub = m.get(TYPE_SALE_FEE) || 0;
    // 国际配送:非 OGL 用 67;OGL 用 100(2026-12-14)
    const deliveryRub = (m.get(TYPE_DELIVERY) || 0) + (m.get(TYPE_OGL_DELIVERY) || 0);
    const totalRub = Number(pkg.accrualTotal) || 0;
    const saleRub = Number(pkg.accrualSaleTotal) || 0;
    // 其它费用 = 应计合计 − 销售佣金(69) − 国际配送(67+100);代理佣金(66)并入其它展示
    const othersRub = round2(totalRub - saleFeeRub - deliveryRub);
    // 由实际配送费(CNY)反推商品重量(整数 g)
    // OGL(Доставка Ozon курьеру):按价值档分段反解(同一价值档小/大两组试算取一致)
    // 其他(ABT Economy 等):旧线性公式 weight = (|delivery| - 3.37) / 0.0281
    const deliveryCny = round2(deliveryRub * rate);
    const deliveryAbs = Math.abs(deliveryCny);
    const derivedWeight = isOglDelivery(pkg.deliveryMethod, pkg.tplIntegrationType)
      ? deriveOglWeight({ valueCny: pkg.orderAmount, deliveryCny: deliveryAbs })
      : (deliveryAbs > DELIVERY_BASE_CNY
        ? Math.floor((deliveryAbs - DELIVERY_BASE_CNY) / DELIVERY_PER_G_CNY)
        : null);
    out.set(pkg.id, {
      rate,
      saleFee: round2(saleFeeRub * rate),
      agentFee: round2(agentRub * rate),
      delivery: deliveryCny,
      others: round2(othersRub * rate),
      total: round2(totalRub * rate),
      sale: round2(saleRub * rate),
      payout: round2((saleRub + totalRub) * rate),
      saleFeeRub: round2(saleFeeRub),
      agentFeeRub: round2(agentRub),
      deliveryRub: round2(deliveryRub),
      othersRub,
      totalRub: round2(totalRub),
      saleRub: round2(saleRub),
      derivedWeight,
    });
  }
  return out;
}

// 计算列表行的利润指标(金额列:订单金额/采购金额/代理佣金/国际配送/其它费用/利润)
// 双口径(2026-09):有真实应计(已完成/已取消且 accrual_total 非空)用真实口径,否则预估口径
//   真实口径: 利润 = (销售+应计合计)×汇率 − 采购;estimated=false(前端显示"实")
//   预估口径: 佣金 = orderAmount × 0.16;estimated=true(前端显示"估")
// 已取消(2026-09-03):无订单收入,佣金不估算(应计无佣金即 0),利润 = −采购(无采购/应计则为 0)
function computeProfit(pkg, cancelled = false, rate = null) {
  const orderAmount = Number(pkg.orderAmount) || 0;
  const purchase = Number(pkg.totalPurchaseAmount) || 0;
  const round2 = (n) => Math.round(n * 100) / 100;

  // 真实应计口径(列表路由已注入 pkg.accrual CNY 分组)
  const a = pkg.accrual;
  if (a?.rate && a.payout != null) {
    const profit = round2(a.payout - purchase);
    // 同时按配送方式估算配送费(基于实际重量,供前端对比展示;OGL 走分档费率并附评分组)
    const w = pkg.weightG != null ? Number(pkg.weightG) : null;
    const deliveryEst = w != null
      ? estimateDeliveryCny({
          weightG: w,
          valueCny: orderAmount,
          deliveryMethodName: pkg.deliveryMethod,
          tplIntegrationType: pkg.tplIntegrationType,
        })
      : null;
    const deliveryGroup = w != null && isOglDelivery(pkg.deliveryMethod, pkg.tplIntegrationType)
      ? getOglGroup(orderAmount, w)?.name || null
      : null;
    // 2026-11-16:真实应计口径下,电子服务费已含在 Ozon payout 中(不参与利润计算),仅按公式估算展示
    const serviceFeeEst = isOglDelivery(pkg.deliveryMethod, pkg.tplIntegrationType)
      ? estimateOglElectronicFeeCny({ valueCny: orderAmount, rubCnyRate: a.rate })
      : null;
    return {
      estimated: false,
      // 佣金兼容字段:非配送类扣款合计(销售佣金+代理佣金+其它;others 已含 66,勿再加 agentFee)
      commission: round2(a.total - a.delivery),
      escrow: a.payout,
      profit,
      // 公式估算的配送费(基于实际重量,仅展示用,不参与利润计算)
      delivery: deliveryEst,
      serviceFee: serviceFeeEst,
      deliveryGroup,
      weightG: w,
      weightSource: pkg.weightSource || null,
      // 已取消订单收入为 0,利润率无意义不显示
      profitRateCost: cancelled ? null : (purchase > 0 ? Math.round((profit / purchase) * 10000) / 100 : null),
      profitRateSale: cancelled ? null : (orderAmount > 0 ? Math.round((profit / orderAmount) * 10000) / 100 : null),
      rubRate: a.rate,
      payoutRub: round2(a.saleRub + a.totalRub),
    };
  }

  // 已取消/已关闭(无应计):无收入,佣金/配送/其它均 0,利润 = −采购
  if (cancelled) {
    return {
      commission: 0,
      escrow: 0,
      profit: round2(-purchase),
      profitRateCost: null,
      profitRateSale: null,
      estimated: true,
      cancelled: true,
    };
  }

  // 已退货且无真实应计(2026-09-15):退货货款必然被 Ozon 全额扣回(应计可能尚未同步),
  // 不做乐观预估(按正常销售估算会虚高),按确定性规则 利润=−采购;退货商品一律销毁,无残值
  if (pkg.isReturned) {
    return {
      commission: 0,
      escrow: 0,
      profit: round2(-purchase),
      profitRateCost: null,
      profitRateSale: null,
      estimated: true,
      returned: true,
    };
  }

  // 预估口径(2026-09-18 抽取为共享 profit-estimator,与价格管理页单点维护):
  // 佣金 16%;配送独立扣减(3.37 + 0.0281×weight_g,CNY);无重量回退 16% 打包口径
  const est = estimateProfit({
    amountCny: orderAmount,
    purchaseCny: purchase,
    weightG: pkg.weightG != null ? Number(pkg.weightG) : null,
    deliveryMethodName: pkg.deliveryMethod,
    tplIntegrationType: pkg.tplIntegrationType,
    rubCnyRate: rate, // 2026-11-16:OGL 电子服务费按汇率换算(2%,15~200 RUB)
  });
  return { ...est, weightSource: pkg.weightSource || null };
}

// ── Tab 计数 ────────────────────────────────────────────────
router.get('/admin/api/order-process/tabs', (_req, res) => {
  res.json(ok(orderPackageDao.tabCounts()));
});

// ── 待导出状态(采购信息跨机文件同步徽标)──────────────────────
// 本机跑过导出脚本(app_config mode=secondary)才激活;
// count = 上次导出后发生过人工操作(采购/称重/交运/搁置)的包裹数(提示性信号)
router.get('/admin/api/order-process/pending-export', (_req, res) => {
  res.json(ok(getPendingExportState()));
});

// ── 已用标签列表(筛选下拉,2026-09-15)──────────────────────
router.get('/admin/api/order-process/tags', (_req, res) => {
  res.json(ok(orderPackageDao.listPackageTags()));
});

// ── 设置标签全局顺序(2026-09-15 v4)────────────────────────
// body: { names: string[] } 全量覆盖,索引即顺序;
// 影响:筛选下拉/选择面板/订单 chip 展示顺序(三者一致)
router.put('/admin/api/order-process/tags-order', (req, res, next) => {
  try {
    const names = req.body?.names;
    if (!Array.isArray(names) || names.length === 0) {
      return res.status(400).json({ ok: false, message: 'names 必须为非空数组' });
    }
    const n = orderPackageDao.setTagOrder(names);
    res.json(ok({ count: n }));
  } catch (e) { next(e); }
});

// ── 包裹列表 ────────────────────────────────────────────────
// query: tab / keyword / storeId / purchaseStatus / arrived / cancelInitiator / page / pageSize
//        / globalKeyword / globalMode(eq|ss) —— 全局搜索:跨所有状态检索(§9.1.1)
//        / sortBy(order|delivering|return) / sortOrder(desc|asc) —— 排序(2026-09-20)
router.get('/admin/api/order-process/list', async (req, res, next) => {
  try {
    const q = req.query;
    const globalKw = String(q.globalKeyword || '').trim();
    const baseFilters = {
      tab: q.tab,
      keyword: q.keyword,
      storeId: q.storeId,
      purchaseStatus: q.purchaseStatus,
      noteFilter: q.noteFilter, // ''|'has'|'none' 备注筛选(2026-09-15)
      tag: q.tag,               // 标签名精确筛选(2026-09-15)
      arrived: q.arrived,
      cancelInitiator: q.cancelInitiator, // client/ozon/seller(仅 cancelled tab 用)
      globalKeyword: globalKw,
      globalMode: q.globalMode,
      sortBy: q.sortBy,         // order|delivering|return(2026-09-20)
      sortOrder: q.sortOrder,   // desc|asc(2026-09-20)
      purchaseUnshippedHours: q.purchaseUnshippedHours, // 采购超 N h 未发货(2026-10-17)
      logisticsStaleHours: q.logisticsStaleHours,      // 物流超 N h 未更新(2026-10-17)
      page: q.page,
      pageSize: q.pageSize,
    };
    let data = orderPackageDao.listPackages(baseFilters);

    // 全局搜索 0 结果且关键词疑似面单条码(纯数字 >=10 位)时,尝试条码→货件号解析(2026-10-25)
    if (data.total === 0 && /^\d{10,}$/.test(globalKw)) {
      const resolved = await resolveBarcodeForList(globalKw, q.storeId);
      if (resolved) {
        data = orderPackageDao.listPackages({
          ...baseFilters,
          storeId: resolved.storeId || q.storeId || undefined,
          globalKeyword: resolved.postingNumber,
          globalMode: 'eq',
        });
      }
    }

    enrichListData(data);
    res.json(ok(data));
  } catch (e) {
    next(e);
  }
});

// ── Tab 聚合统计(当前 Tab+筛选全集不分页,分四组:已结算/已采购未结算/已取消/已退货)─────
// query 同 /list(除不接 page/pageSize)
// 已结算组:delivered 且应计同时含 type 66 和 67(真实口径)
// 已采购未结算组:已采购(purchase_status != 'none')且不满足已结算且非已取消(预估口径)
// 已取消组(2026-09-15):利润=−采购(无应计)或应计退款口径,利润率无意义不计算
// 已退货组(2026-09-15):妥投后退货退款,按行内同口径利润单独汇总
router.get('/admin/api/order-process/summary', (req, res, next) => {
  try {
    const q = req.query;
    const data = orderPackageDao.aggregatePackages({
      tab: q.tab,
      keyword: q.keyword,
      storeId: q.storeId,
      purchaseStatus: q.purchaseStatus,
      noteFilter: q.noteFilter,
      tag: q.tag,
      arrived: q.arrived,
      cancelInitiator: q.cancelInitiator,
      globalKeyword: q.globalKeyword,
      globalMode: q.globalMode,
    });
    const pkgs = data.packages;
    const pkgIds = pkgs.map((p) => p.id);
    const rateInfo = resolveRubCnyRate();
    const rate = rateInfo?.rate;
    // 调一次 typeSums,给 buildAccrualBreakdown 用
    const typeSums = getAccrualTypeSumsByPackageIds(pkgIds);
    const accrualMap = buildAccrualBreakdown(pkgs, typeSums, rate);
    // 批量查包裹重量(供 computeProfit 走国际配送公式 3.37 + 0.0281 × weight_g)
    const weightMap = orderPackageDao.getWeightsByPackageIds(pkgIds);
    for (const pkg of pkgs) {
      if (accrualMap.has(pkg.id)) pkg.accrual = accrualMap.get(pkg.id);
      if (weightMap.has(pkg.id)) {
        pkg.weightG = weightMap.get(pkg.id).weightG;
        pkg.weightSource = weightMap.get(pkg.id).source;
      }
      pkg.profit = computeProfit(pkg, pkg.operateStatus === 'cancelled', rate);
    }

    const round2 = (n) => Math.round(n * 100) / 100;
    const settled = { orderCount: 0, totalOrderAmount: 0, totalPurchaseAmount: 0, totalProfit: 0, profitRateSale: null, profitRateCost: null, estimated: !rate };
    const pendingSettled = { orderCount: 0, totalOrderAmount: 0, totalPurchaseAmount: 0, totalProfit: 0, profitRateSale: null, profitRateCost: null, estimated: true };
    // 已取消(2026-09-15):利润=−采购(无应计)或应计退款口径(有应计),利润率无意义不计算
    // byInitiator:按取消发起者细分(client/ozon/seller/unknown);ozonQualityInspection:ozon 取消中质检单(992/994)
    const cancelled = {
      orderCount: 0, totalOrderAmount: 0, totalPurchaseAmount: 0, totalProfit: 0, estimated: !rate,
      byInitiator: { client: 0, ozon: 0, seller: 0, unknown: 0 },
      ozonQualityInspection: 0,
    };
    // 已退货(2026-09-15):妥投后退货退款,按行内同口径利润单独汇总
    const returned = { orderCount: 0, totalOrderAmount: 0, totalPurchaseAmount: 0, totalProfit: 0, profitRateSale: null, profitRateCost: null, estimated: !rate };
    let cancelledCount = 0;
    let returnedCount = 0;

    for (const pkg of pkgs) {
      const isCancelled = pkg.operateStatus === 'cancelled';
      if (isCancelled) {
        cancelledCount++;
        cancelled.orderCount++;
        cancelled.totalOrderAmount += pkg.orderAmount;
        cancelled.totalPurchaseAmount += pkg.totalPurchaseAmount;
        cancelled.totalProfit += pkg.profit.profit;
        if (pkg.profit.estimated) cancelled.estimated = true;
        // 细分:按取消发起者计数;ozon 取消中质检单(992/994)单独计数
        const init = pkg.cancellationType;
        if (init === 'client' || init === 'ozon' || init === 'seller') {
          cancelled.byInitiator[init]++;
          if (init === 'ozon' && (pkg.cancelReasonId === 992 || pkg.cancelReasonId === 994)) {
            cancelled.ozonQualityInspection++;
          }
        } else {
          cancelled.byInitiator.unknown++;
        }
        continue;
      }
      // 已退货订单不参与"已成功/已采购未结算"两组汇总(与 Tab 口径一致,单独成组)
      if (pkg.isReturned) {
        returnedCount++;
        returned.orderCount++;
        returned.totalOrderAmount += pkg.orderAmount;
        returned.totalPurchaseAmount += pkg.totalPurchaseAmount;
        returned.totalProfit += pkg.profit.profit;
        if (pkg.profit.estimated) returned.estimated = true;
        continue;
      }

      const isSettled = pkg.operateStatus === 'settled'; // 2026-11:状态值已固化,无需再运行时判定

      if (isSettled) {
        settled.orderCount++;
        settled.totalOrderAmount += pkg.orderAmount;
        settled.totalPurchaseAmount += pkg.totalPurchaseAmount;
        settled.totalProfit += pkg.profit.profit;
        if (pkg.profit.estimated) settled.estimated = true;
      } else if (pkg.purchaseStatus !== 'none') {
        // 已采购未结算(含未妥投的已采购订单,符合用户原话语义)
        pendingSettled.orderCount++;
        pendingSettled.totalOrderAmount += pkg.orderAmount;
        pendingSettled.totalPurchaseAmount += pkg.totalPurchaseAmount;
        pendingSettled.totalProfit += pkg.profit.profit;
      }
    }

    settled.totalOrderAmount = round2(settled.totalOrderAmount);
    settled.totalPurchaseAmount = round2(settled.totalPurchaseAmount);
    settled.totalProfit = round2(settled.totalProfit);
    settled.profitRateSale = settled.totalOrderAmount > 0 ? Math.round((settled.totalProfit / settled.totalOrderAmount) * 10000) / 100 : null;
    settled.profitRateCost = settled.totalPurchaseAmount > 0 ? Math.round((settled.totalProfit / settled.totalPurchaseAmount) * 10000) / 100 : null;

    pendingSettled.totalOrderAmount = round2(pendingSettled.totalOrderAmount);
    pendingSettled.totalPurchaseAmount = round2(pendingSettled.totalPurchaseAmount);
    pendingSettled.totalProfit = round2(pendingSettled.totalProfit);
    pendingSettled.profitRateSale = pendingSettled.totalOrderAmount > 0 ? Math.round((pendingSettled.totalProfit / pendingSettled.totalOrderAmount) * 10000) / 100 : null;
    pendingSettled.profitRateCost = pendingSettled.totalPurchaseAmount > 0 ? Math.round((pendingSettled.totalProfit / pendingSettled.totalPurchaseAmount) * 10000) / 100 : null;

    cancelled.totalOrderAmount = round2(cancelled.totalOrderAmount);
    cancelled.totalPurchaseAmount = round2(cancelled.totalPurchaseAmount);
    cancelled.totalProfit = round2(cancelled.totalProfit);

    returned.totalOrderAmount = round2(returned.totalOrderAmount);
    returned.totalPurchaseAmount = round2(returned.totalPurchaseAmount);
    returned.totalProfit = round2(returned.totalProfit);
    returned.profitRateSale = returned.totalOrderAmount > 0 ? Math.round((returned.totalProfit / returned.totalOrderAmount) * 10000) / 100 : null;
    returned.profitRateCost = returned.totalPurchaseAmount > 0 ? Math.round((returned.totalProfit / returned.totalPurchaseAmount) * 10000) / 100 : null;

    // 整体(终态合计,2026-09-15):已成功 + 已取消 + 已退货 三组之和
    // 不含"已采购未结算"(在途,未到终态);利润率按合计算,估/实取任一估则估
    const overall = {
      orderCount: settled.orderCount + cancelled.orderCount + returned.orderCount,
      totalOrderAmount: round2(settled.totalOrderAmount + cancelled.totalOrderAmount + returned.totalOrderAmount),
      totalPurchaseAmount: round2(settled.totalPurchaseAmount + cancelled.totalPurchaseAmount + returned.totalPurchaseAmount),
      totalProfit: round2(settled.totalProfit + cancelled.totalProfit + returned.totalProfit),
      estimated: (settled.orderCount > 0 && settled.estimated) || (cancelled.orderCount > 0 && cancelled.estimated) || (returned.orderCount > 0 && returned.estimated),
    };
    overall.profitRateSale = overall.totalOrderAmount > 0 ? Math.round((overall.totalProfit / overall.totalOrderAmount) * 10000) / 100 : null;
    overall.profitRateCost = overall.totalPurchaseAmount > 0 ? Math.round((overall.totalProfit / overall.totalPurchaseAmount) * 10000) / 100 : null;

    res.json(ok({
      overall,
      settled,
      pendingSettled,
      cancelled,
      returned,
      returnedCount,
      totalOrders: settled.orderCount + pendingSettled.orderCount + cancelledCount + returnedCount,
      cancelledCount,
      truncated: data.truncated,
      truncatedAt: data.truncatedAt,
      totalUnfiltered: data.truncated ? data.total : null,
      rubRate: rateInfo,
    }));
  } catch (e) {
    next(e);
  }
});

// ── 包裹详情 ────────────────────────────────────────────────
// 响应追加 accruals(应计明细,含 CNY 换算字段)+ accrual(CNY 分组)+ rubRate(汇率)
router.get('/admin/api/order-process/detail/:id', (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const detail = orderPackageDao.getPackageDetail(id);
    if (!detail) return res.status(404).json({ ok: false, message: '包裹不存在' });
    const rateInfo = resolveRubCnyRate();
    const rate = rateInfo?.rate;
    // 明细行附 CNY 换算(amountCny/sellerPriceCny;RUB 原值保留在 amount/sellerPrice)
    detail.accruals = getAccrualsByPackageIds([id]).map((a) => ({
      ...a,
      amountCny: rate != null ? Math.round((Number(a.amount) || 0) * rate * 100) / 100 : null,
      sellerPriceCny: rate != null && a.sellerPrice != null
        ? Math.round(Number(a.sellerPrice) * rate * 100) / 100 : null,
    }));
    const accrualMap = buildAccrualBreakdown([detail.package], getAccrualTypeSumsByPackageIds([id]), rate);
    if (accrualMap.has(id)) detail.package.accrual = accrualMap.get(id);
    // 注入包裹重量(供 computeProfit 走国际配送公式 3.37 + 0.0281 × weight_g)
    const weightMap = orderPackageDao.getWeightsByPackageIds([id]);
    if (weightMap.has(id)) {
      detail.package.weightG = weightMap.get(id).weightG;
      detail.package.weightSource = weightMap.get(id).source;
    }
    detail.rubRate = rateInfo;
    // 2026-11-16:详情接口同样返回取消原因中文(与列表一致),安卓/H5/Web 统一展示中文
    detail.package.cancelReasonCn = translateCancelReason(detail.package.cancelReason);
    detail.package.profit = computeProfit(detail.package, detail.package.operateStatus === 'cancelled', rate);
    // OGL 拆包分析(与列表同口径,详情页展示完整公式)
    const dItems = detail.items || [];
    detail.package.splitAnalysis = analyzeOglSplit({
      tplIntegrationType: detail.package.tplIntegrationType,
      orderAmountCny: Number(detail.package.orderAmount) || 0,
      weightG: detail.package.weightG,
      multiSku: dItems.length !== 1,
      unitQuantity: dItems.length === 1 ? dItems[0].quantity : undefined,
      unitPriceCny: dItems.length === 1 ? Number(dItems[0].price) : undefined,
      operateStatus: detail.package.operateStatus,
      rubCnyRate: rate,
    });
    // 2026-11-28:详情页返回已维护货源(安卓未采购订单详情"货源商品"展示)
    detail.supplierProducts = supplierProductsService.getSourcesForSkus(
      (dItems.length ? dItems : detail.package.items || []).map((it) => it.sku)
    );
    res.json(ok(detail));
  } catch (e) {
    next(e);
  }
});

// PUT /admin/api/order-process/sku-weight/:sku —— 设置/清除本系统商品重量(2026-11)
// 与商品管理页 custom_weight_g 同一字段:参与订单重量计算(优先级高于 Ozon 后台重量),
// 供 web/安卓/H5 三端订单详情按 SKU 直接维护,无需跳转商品管理。
// body: { weightG: number|null }  null/空 = 清除本系统重量(回退 Ozon 重量)
// SKU 尚未进入本地商品缓存时自动建占位记录(data='{}'),下次商品同步回填真实数据。
router.put('/admin/api/order-process/sku-weight/:sku', (req, res, next) => {
  try {
    const sku = String(req.params.sku || '').trim();
    if (!sku) return res.status(400).json({ ok: false, message: '需要 sku 参数' });
    const raw = req.body?.weightG;
    let weightG = null;
    if (raw !== null && raw !== undefined && raw !== '') {
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 0) {
        return res.status(400).json({ ok: false, message: '重量必须为非负数字' });
      }
      weightG = v;
    }
    // 自动建占位记录(仅当 SKU 不存在时;不覆盖已同步的真实商品数据)
    db.prepare(
      `INSERT INTO product_data_cache (sku, data, store_id, fetched_at) VALUES (?, '{}', NULL, datetime('now'))
       ON CONFLICT(sku) DO NOTHING`
    ).run(sku);
    db.prepare(`UPDATE product_data_cache SET custom_weight_g = ? WHERE sku = ?`).run(weightG, sku);
    res.json(ok({ sku, customWeightG: weightG }));
  } catch (e) {
    next(e);
  }
});

// PUT /admin/api/order-process/sku-alias/:sku —— 设置/清除本系统商品别名(2026-11-16)
// 与 sku-weight 同构:本地维护 product_data_cache.custom_alias,订单详情设置,通知/列表展示用。
// body: { alias: string|null }  空/null = 清除别名
router.put('/admin/api/order-process/sku-alias/:sku', (req, res, next) => {
  try {
    const sku = String(req.params.sku || '').trim();
    if (!sku) return res.status(400).json({ ok: false, message: '需要 sku 参数' });
    const raw = req.body?.alias;
    const alias = raw == null ? null : String(raw).trim() || null;
    db.prepare(
      `INSERT INTO product_data_cache (sku, data, store_id, fetched_at) VALUES (?, '{}', NULL, datetime('now'))
       ON CONFLICT(sku) DO NOTHING`
    ).run(sku);
    db.prepare(`UPDATE product_data_cache SET custom_alias = ? WHERE sku = ?`).run(alias, sku);
    res.json(ok({ sku, customAlias: alias }));
  } catch (e) {
    next(e);
  }
});

// GET /admin/api/order-process/purchase-history/:packageId —— 未采购订单"最近采购参考"(2026-10-28)
// 按包裹商品 SKU 精确匹配历史采购单(最多5条),供未采购订单录入采购时参考最近价格/供应商/买家账号
// 2026-10-29:由 offer_id 改为 SKU(同 SKU 可能因改款/变体有多个 offer_id,仅按 offer_id 会漏同款历史单)
router.get('/admin/api/order-process/purchase-history/:packageId', (req, res, next) => {
  try {
    const packageId = Number(req.params.packageId);
    if (!packageId) return res.status(400).json({ ok: false, message: 'packageId 必填' });
    const detail = orderPackageDao.getPackageDetail(packageId);
    if (!detail) return res.status(404).json({ ok: false, message: '包裹不存在' });
    const skus = (detail.items || []).map((it) => it.sku);
    const history = orderPackageDao.getRecentPurchasesBySkus(skus, 5);
    // 2026-11-15:后台预热历史采购商品图到本地图床(1688 等 CDN 图片懒下载可能滞后,
    // 返回时即触发 ensureImageCached,保证前端展示时文件已就绪)
    for (const h of history || []) {
      for (const it of h.items || []) {
        const u = it?.thumbUrl;
        if (typeof u === 'string' && u.trim()) {
          let src = u.trim();
          try {
            const parsed = new URL(src);
            const s = parsed.searchParams.get('src');
            if (s) src = s;
          } catch { /* 原 URL 直接使用 */ }
          void ensureImageCached(src).catch(() => {});
        }
      }
    }
    res.json(ok(history));
  } catch (e) {
    next(e);
  }
});

// GET /admin/api/order-process/detail/:id/stock —— 查询订单商品库存(2026-10-17)
// 策略(2026-10-18):订单里的 offer_id 可能因商品改款/重新上架与 Ozon 当前不一致,
// 先按订单 offer_id 查 /v3/product/info/list,未命中的商品再按 sku 回退查询。
// Ozon 返回 stocks 为 { has_stock, stocks:[{present,reserved,sku,source}] },source=fbs 即卖家仓库库存。
// 返回时 offerId 用订单原始 offer_id,保证前端按 offerId 关联展示。
router.get('/admin/api/order-process/detail/:id/stock', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const detail = orderPackageDao.getPackageDetail(id);
    if (!detail) return res.status(404).json({ ok: false, message: '包裹不存在' });
    const storeId = detail.package.storeId;
    const store = config.loadStores().find((s) => s.id === storeId);
    if (!store) return res.json(ok({ stocks: [] })); // 店铺已下架等:返回空,前端不展示库存
    const items = detail.items || [];
    if (!items.length) return res.json(ok({ stocks: [] }));

    // sku -> { present, reserved, productId }
    const foundBySku = new Map();
    const parseStock = (it) => {
      const arr = it?.stocks && Array.isArray(it.stocks.stocks) ? it.stocks.stocks : [];
      const fbs = arr.filter((s) => !s.source || s.source === 'fbs');
      const present = fbs.reduce((sum, s) => sum + (Number(s.present) || 0), 0);
      const reserved = fbs.reduce((sum, s) => sum + (Number(s.reserved) || 0), 0);
      return { present, reserved, productId: String(it.id || '') };
    };

    const offerItems = items.filter((it) => it.offerId);
    if (offerItems.length) {
      const r = await productInfoList(store, offerItems.map((it) => it.offerId));
      for (const oi of r?.items || []) {
        if (oi && oi.sku != null) foundBySku.set(String(oi.sku), parseStock(oi));
      }
    }
    const missing = items.filter((it) => it.sku != null && String(it.sku).trim() !== '' && !foundBySku.has(String(it.sku)));
    if (missing.length) {
      const r = await productInfoListBySku(store, missing.map((it) => Number(it.sku)));
      for (const oi of r?.items || []) {
        if (oi && oi.sku != null) foundBySku.set(String(oi.sku), parseStock(oi));
      }
    }

    const stocks = items
      .map((it) => {
        const info = it.sku != null ? foundBySku.get(String(it.sku)) : undefined;
        if (!info) return null;
        return {
          sku: it.sku,
          offerId: it.offerId, // 用订单原始 offer_id,前端 stockMap 按 offerId 匹配
          productId: info.productId,
          present: info.present,
          reserved: info.reserved,
          total: info.present + info.reserved,
        };
      })
      .filter(Boolean);
    res.json(ok({ stocks }));
  } catch (e) {
    next(e);
  }
});

// POST /admin/api/order-process/detail/:id/stock —— 修改订单商品库存(2026-10-17)
// body: { offerId, stock }  → 调 Ozon /v2/products/stocks 更新当前店铺仓库库存
router.post('/admin/api/order-process/detail/:id/stock', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const offerId = String(req.body?.offerId || '');
    const stock = Number(req.body?.stock);
    if (!offerId) return next(new ApiError(ErrorCode.VALIDATION_ERROR, 'offerId 必填'));
    if (!Number.isFinite(stock) || stock < 0) return next(new ApiError(ErrorCode.VALIDATION_ERROR, 'stock 必须为非负整数'));
    const detail = orderPackageDao.getPackageDetail(id);
    if (!detail) return res.status(404).json({ ok: false, message: '包裹不存在' });
    const storeId = detail.package.storeId;
    const store = config.loadStores().find((s) => s.id === storeId);
    if (!store) return next(new ApiError(ErrorCode.RESOURCE_NOT_FOUND, '店铺不存在: ' + storeId));
    // 先查 product_id(/v2/products/stocks 需要 product_id + offer_id)
    // 订单 offer_id 可能已改款/重新上架,查不到时按 body.sku 回退(2026-10-18)
    const sku = req.body?.sku ? Number(req.body.sku) : 0;
    let pInfo = (await productInfoList(store, [offerId]))?.items?.[0];
    if (!pInfo && sku) {
      pInfo = (await productInfoListBySku(store, [sku]))?.items?.[0];
    }
    if (!pInfo) return next(new ApiError(ErrorCode.RESOURCE_NOT_FOUND, `Ozon 未查到商品 offer_id=${offerId}`));
    // 用 Ozon 当前有效的 offer_id 设置库存(订单旧 offer_id 可能已失效)
    const targetOfferId = pInfo.offer_id || offerId;
    const upd = await productStocks(store, [{ offerId: targetOfferId, productId: Number(pInfo.id), stock: Math.round(stock) }]);
    const updated = upd?.result?.[0]?.updated ?? false;
    res.json(ok({ updated }));
  } catch (e) {
    next(e);
  }
});

// ── 查询采购单已关联包裹(拼单提交前提示用)─────────────────
router.get('/admin/api/order-process/purchase/lookup', (req, res, next) => {
  try {
    const { platform, purchaseSn } = req.query;
    if (!platform || !purchaseSn) {
      return res.status(400).json({ ok: false, message: 'platform/purchaseSn 必填' });
    }
    res.json(ok(orderPackageDao.lookupPurchase(platform, purchaseSn)));
  } catch (e) {
    next(e);
  }
});

// ── 提交采购信息(模式B)────────────────────────────────────
// body: {
//   packageId, platform?, purchaseSn?, paymentAmount?, logisticsCompany?, logisticsNo?,
//   buyerAccount?, sellerName?, note?,
//   items: [{ itemId, amount, quantity }],
//   platformGoods?: [{ goodsName, spec, price, number, thumbUrl }] —— 平台订单商品(导入勾选携带),直接写入 items_json
//   allocMode?: 'manual' | 'auto'  —— manual=手动填金额, auto=按quantity加权自动分摊
// }
// 提交即流转:包裹 wait_process → wait_stock(待入库)
// 保存后兜底:手填单号(无 platformGoods)且平台单号单一时,异步搜索详情自动补全 items_json

// 采购单自动补全(2026-09-16):按单号跨账号搜索平台订单详情,goods 含 thumbUrl 时写入 items_json
// 场景:模式B手填单号保存时无商品信息,后台异步拉详情补全,免手动"补全采购订单信息"
// 失败仅记日志不阻塞流程(浏览器未开/登录失效时用户可手动补全兜底)
const AUTO_ENRICH_SEARCH = {
  '1688': (orderSn, accounts) => searchAliOrder(orderSn, accounts),
  yangkeduo: (orderSn, accounts) => searchPddOrder(orderSn, accounts),
  taobao: (orderSn, accounts) => searchTaobaoOrder(orderSn, accounts),
  xianyu: (orderSn, accounts) => searchXianyuOrder(orderSn, accounts),
};
async function autoEnrichPurchase(dbPlatform, orderSn) {
  try {
    const po = db
      .prepare(`SELECT id, items_json, seller_name FROM op_purchase_order WHERE platform = ? AND purchase_sn = ?`)
      .get(dbPlatform, orderSn);
    if (!po) return;
    // 2026-10-28:已有图但缺卖家名时不提前返回——继续搜索,只回填卖家名不覆盖已有商品图
    const hasThumb = !!(po.items_json && po.items_json.includes('thumbUrl'));
    const hasSeller = !!(po.seller_name && String(po.seller_name).trim());
    if (hasThumb && hasSeller) return;
    const searchFn = AUTO_ENRICH_SEARCH[dbPlatform];
    const accounts = config.platformAccounts[{ '1688': 'ali1688', yangkeduo: 'pdd', taobao: 'taobao', xianyu: 'xianyu' }[dbPlatform]] || [];
    if (!searchFn || !accounts.length) return;
    const { result } = await searchFn(orderSn, accounts);
    if (!result?.goods?.length && !result?.sellerName) return;
    // 2026-10-27:搜索结果带回 sellerName,随补全一并回填(手动录入单买家账号已有,卖家名缺失)
    const r = orderPackageDao.enrichPurchaseItems([{
      platform: dbPlatform,
      purchaseSn: orderSn,
      sellerName: result.sellerName || null,
      goods: hasThumb ? [] : result.goods, // 已有图只回填卖家名,不重复写 items_json
    }]);
    if (r.updated > 0) logger.info({ platform: dbPlatform, purchaseSn: orderSn, goods: result.goods.length }, '[order-process] 采购单自动补全完成');
    // 2026-11-27:补全后采购单具备商品行 → 单商品行单 SKU 时自动积累货源
    try {
      const sp = supplierProductsService.accumulateFromPurchaseOrder(po.id);
      if (sp.updated) logger.info({ purchaseOrderId: po.id, sourceId: sp.id }, '[order-process] 补全后自动积累货源');
    } catch { /* 货源积累失败不阻塞补全 */ }
  } catch (e) {
    logger.warn({ platform: dbPlatform, purchaseSn: orderSn, err: e?.message }, '[order-process] 采购单自动补全失败(可手动补全兜底)');
  }
}

router.post('/admin/api/order-process/purchase', (req, res, next) => {
  try {
    const b = req.body || {};
    const packageId = Number(b.packageId);
    if (!packageId) return res.status(400).json({ ok: false, message: 'packageId 必填' });
    const items = Array.isArray(b.items) ? b.items : [];
    if (items.length === 0) {
      return res.status(400).json({ ok: false, message: '至少填写一行采购金额' });
    }
    const isAuto = b.allocMode === 'auto';
    // 校验:auto 模式看 paymentAmount(总额按数量加权分摊);manual 看每行 amount
    const hasAmount = isAuto ? Number(b.paymentAmount) > 0 : items.some((it) => Number(it.amount) > 0);
    const hasLogisticsNo = !!b.logisticsNo;
    if (!hasAmount && !hasLogisticsNo) {
      return res.status(400).json({ ok: false, message: '请填写采购金额或国内快递单号' });
    }
    // 2026-09-19 手工单(无单号)下线:新建提交必须携带采购单号,防止再产生 platform=other+无单号的空壳手工单
    if (!String(b.purchaseSn || '').trim()) {
      return res.status(400).json({ ok: false, message: '请填写采购单号或从平台订单选择(已不支持无单号手工单)' });
    }
    // 2026-09-20 多单号防误粘:一次提交只允许一个采购单号
    // 实测事故:两个单号连逗号一起粘进输入框,系统按"一个单号"建单导致
    // 单号拼接/物流同步失败/单号查找语义混乱(采购单 260915-216226916643751,260920-...)
    if (/[,，;；\s]/.test(String(b.purchaseSn).trim())) {
      return res.status(400).json({ ok: false, message: '采购单号一次只能填写一个(检测到分隔符或多个单号)，多个采购单请分次提交' });
    }
    // 平台订单商品:过滤出有 thumbUrl 的(与 enrichPurchaseItems 口径一致),序列化后随 upsert 写入
    // 2026-10-17:落库前统一去掉平台缩略图尺寸后缀(1688 .80x80.jpg → 原图),保证采购主图清晰
    const goodsArr = (Array.isArray(b.platformGoods) ? b.platformGoods : [])
      .filter((g) => g && g.thumbUrl)
      .map((g) => ({ ...g, thumbUrl: stripImageSizeSuffix(g.thumbUrl) }));
    const itemsJson = goodsArr.length ? JSON.stringify(goodsArr) : null;
    const r = orderPackageDao.submitPurchase({
      packageId,
      platform: b.platform || 'other',
      purchaseSn: b.purchaseSn || null,
      paymentAmount: b.paymentAmount,
      logisticsCompany: b.logisticsCompany || null,
      logisticsNo: b.logisticsNo || null,
      buyerAccount: b.buyerAccount || null,
      buyerUserId: b.buyerUserId || null,
      sellerName: b.sellerName || null,
      note: b.note || null,
      items,
      itemsJson,
      allocMode: isAuto ? 'auto' : 'manual',
    });
    // 2026-11-27:单商品行且单 SKU 的采购 → 自动积累货源(多商品行只生成候选,人工确认)
    try {
      const sp = supplierProductsService.accumulateFromPurchaseOrder(r.purchaseOrderId);
      if (sp.updated) {
        logger.info({ purchaseOrderId: r.purchaseOrderId, sourceId: sp.id, created: sp.created }, '[order-process] 采购自动积累货源');
      }
    } catch (e) {
      logger.warn({ purchaseOrderId: r.purchaseOrderId, err: e?.message }, '[order-process] 采购自动积累货源失败');
    }
    // 异步自动补全:无 goods 写入(手填)或未填卖家名时,且是可搜索平台的单一单号,后台拉详情
    // 2026-10-29:放宽为"无图或缺卖家名"都触发——带平台商品图提交但卖家名为空的单,
    // 也会走 autoEnrichPurchase(内部已有图则只回填卖家名、不覆盖 items_json)
    const sn = String(b.purchaseSn || '').trim();
    const needSeller = !String(b.sellerName || '').trim();
    if ((!goodsArr.length || needSeller) && AUTO_ENRICH_SEARCH[b.platform] && sn && !sn.includes(',')) {
      setImmediate(() => autoEnrichPurchase(b.platform, sn));
    }
    // 回填本系统维护的采购价/重量(仅空值时,有值不动;2026-09-19)
    try {
      const bf = orderPackageDao.backfillProductCache(packageId);
      if (bf.purchaseFilled || bf.weightFilled) {
        logger.info({ packageId, ...bf }, '[order-process] 自动回填采购价/重量');
      }
    } catch (e) {
      logger.warn({ packageId, err: e.message }, '[order-process] 回填采购价/重量失败');
    }
    // 保存后异步补查物流(2026-09-17):采购弹窗列表已不再逐单查物流(1688限流主因),
    // 勾选保存为采购订单后统一补一次(1688补单号+拉轨迹/PDD搜索+轨迹,限速2s/单)
    setImmediate(async () => {
      try {
        await syncPurchaseLogisticsForPackage(packageId);
      } catch (e) {
        logger.warn({ packageId, err: e.message }, '[order-process] 保存后补查采购物流失败');
      }
    });
    logger.info({ packageId, purchaseOrderId: r.purchaseOrderId, allocMode: isAuto ? 'auto' : 'manual', goodsSaved: goodsArr.length }, '[order-process] 采购信息已提交');
    res.json(ok(r));
  } catch (e) {
    next(e);
  }
});

// ── 修改已有采购的分摊金额(采购弹窗取消「自动填写金额」后手填保存)──
// body: { packageId, items: [{ itemId, amount }] }
// 语义:不新增采购单,只更新已有 link 的 allocated_amount;行级归属唯一才可修改
router.post('/admin/api/order-process/purchase-alloc', (req, res, next) => {
  try {
    const packageId = Number(req.body?.packageId);
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!packageId) return res.status(400).json({ ok: false, message: 'packageId 必填' });
    if (!items.length) return res.status(400).json({ ok: false, message: '至少填写一行采购金额' });
    const r = orderPackageDao.updatePurchaseAlloc({ packageId, items });
    // 回填本系统维护的采购价(仅空值时,有值不动;2026-09-19)
    try {
      const bf = orderPackageDao.backfillProductCache(packageId);
      if (bf.purchaseFilled || bf.weightFilled) {
        logger.info({ packageId, ...bf }, '[order-process] 自动回填采购价/重量(改分摊)');
      }
    } catch (e) {
      logger.warn({ packageId, err: e.message }, '[order-process] 回填采购价/重量失败(改分摊)');
    }
    logger.info({ packageId, ...r }, '[order-process] 采购分摊金额已修改');
    res.json(ok(r));
  } catch (e) {
    next(e);
  }
});

// ── 手动录入/修改采购单国内物流单号(2026-09-20,咸鱼等无物流接口平台)──
// body: { purchaseOrderId, logisticsNo, logisticsCompany? }
// 咸鱼列表接口不返回物流单号,卖家发货后用户从咸鱼订单/聊天复制单号手动录入;
// 状态联动 wait_send/wait_pay→shipped,关联包裹头程物流空值补齐;详见 DAO 注释
router.post('/admin/api/order-process/purchase-logistics', (req, res, next) => {
  try {
    const purchaseOrderId = Number(req.body?.purchaseOrderId);
    if (!Number.isInteger(purchaseOrderId) || purchaseOrderId <= 0) {
      return res.status(400).json({ ok: false, message: 'purchaseOrderId 必填' });
    }
    const r = orderPackageDao.updatePurchaseLogistics({
      purchaseOrderId,
      logisticsNo: req.body?.logisticsNo,
      logisticsCompany: req.body?.logisticsCompany,
    });
    logger.info({ ...r }, '[order-process] 采购单物流单号已录入');
    res.json(ok(r));
  } catch (e) {
    next(e);
  }
});

// ── 清空采购信息(采购弹窗空表单保存:冲回全部关联+聚合/头程物流归零)──
// body: { packageId }
// 返回 { cleared, hadPurchase };不回退 operate_status(回流待处理走 /revert)
router.post('/admin/api/order-process/purchase/clear', (req, res, next) => {
  try {
    const packageId = Number(req.body?.packageId);
    if (!packageId) return res.status(400).json({ ok: false, message: 'packageId 必填' });
    const r = orderPackageDao.clearAllPurchase(packageId);
    logger.info({ packageId, ...r }, '[order-process] 采购信息已清空');
    res.json(ok(r));
  } catch (e) {
    next(e);
  }
});

// ── 取消采购关联 ────────────────────────────────────────────
router.post('/admin/api/order-process/unlink', (req, res, next) => {
  try {
    const purchaseOrderId = Number(req.body?.purchaseOrderId);
    const packageId = Number(req.body?.packageId);
    if (!purchaseOrderId || !packageId) {
      return res.status(400).json({ ok: false, message: 'purchaseOrderId/packageId 必填' });
    }
    orderPackageDao.unlinkPurchase(purchaseOrderId, packageId);
    res.json(ok({ purchaseOrderId, packageId }));
  } catch (e) {
    next(e);
  }
});

// ── 退回待处理(取消全部采购关联,回流未采购)──────────────
router.post('/admin/api/order-process/revert', (req, res, next) => {
  try {
    const packageId = Number(req.body?.packageId);
    if (!packageId) return res.status(400).json({ ok: false, message: 'packageId 必填' });
    orderPackageDao.revertToWaitProcess(packageId);
    res.json(ok({ packageId }));
  } catch (e) {
    next(e);
  }
});

// ── 搁置/恢复 ───────────────────────────────────────────────
router.post('/admin/api/order-process/ignore', (req, res, next) => {
  try {
    const packageId = Number(req.body?.packageId);
    if (!packageId) return res.status(400).json({ ok: false, message: 'packageId 必填' });
    orderPackageDao.setIgnored(packageId, !!req.body?.ignored);
    res.json(ok({ packageId, ignored: !!req.body?.ignored }));
  } catch (e) {
    next(e);
  }
});

// ── 更新本地备注/标签(2026-09-15)─────────────────────────
// body: { packageId, note?: string|null, tags?: string[] }
// note/tags 不传的字段不动;note 传 null/'' 清空;tags 传空数组清空
router.post('/admin/api/order-process/package-meta', (req, res, next) => {
  try {
    const packageId = Number(req.body?.packageId);
    if (!packageId) return res.status(400).json({ ok: false, message: 'packageId 必填' });
    const { note, tags } = req.body || {};
    if (note === undefined && tags === undefined) {
      return res.status(400).json({ ok: false, message: 'note/tags 至少传一个' });
    }
    if (tags !== undefined && !Array.isArray(tags)) {
      return res.status(400).json({ ok: false, message: 'tags 须为数组' });
    }
    const updated = orderPackageDao.updatePackageMeta(packageId, {
      note: typeof note === 'string' ? note : note === null ? '' : undefined,
      tags,
    });
    if (!updated) return res.status(404).json({ ok: false, message: '包裹不存在' });
    res.json(ok({
      packageId,
      note: updated.note,
      tags: updated.tags ? updated.tags.split(',').filter(Boolean) : [],
    }));
  } catch (e) {
    next(e);
  }
});

// ── 标记已打印面单(交运)──────────────────────────────────
router.post('/admin/api/order-process/print-label', (req, res, next) => {
  try {
    const packageId = Number(req.body?.packageId);
    if (!packageId) return res.status(400).json({ ok: false, message: 'packageId 必填' });
    orderPackageDao.markWaybillPrinted(packageId);
    res.json(ok({ packageId }));
  } catch (e) {
    next(e);
  }
});

// ── 扫描打单(2026-09,设计文档: docs/扫描打单-功能设计.md;2026-11 纠正:仅针对「待打单」)──
//   POST /admin/api/order-process/scan-ship/submit    提交打单重量(权威状态校验,仅 wait_stick 落库)
//     wait_stick → 称重打单:打印面单后进入待发运(wait_dispatch),交运在订单处理/发运管理进行
//   GET  /admin/api/order-process/scan-ship/records   打单记录(今日/昨日,北京时间日界)

// 非可扫描状态(非待打单)的拦截提示(前端横幅直接展示;仅 wait_stick 可提交不拦截)
const SHIP_BLOCK_MESSAGES = {
  wait_process: '订单状态问题:待采购(未采购),请先提交采购信息',
  wait_stock: '订单状态问题:待入库,请先完成入库',
  wait_dispatch: '订单状态问题:待发运,请到订单处理/发运管理中交运',
  dispatching: '订单状态问题:交运中',
  delivering: '订单状态问题:集运中',
  signed: '订单状态问题:已签收',
  settled: '订单状态问题:已成功',
  cancelled: '订单状态问题:订单已取消',
};

// 北京时间日界 → UTC 区间:北京 00:00 = UTC 前一日 16:00
// 返回 { startAt, endAt } UTC ISO 字符串,区间 [startAt, endAt)
function beijingDayRangeUtc(day) {
  const bjNow = new Date(Date.now() + 8 * 3600_000);
  let start = Date.UTC(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate()) - 8 * 3600_000;
  if (day === 'yesterday') start -= 86400_000;
  return { startAt: new Date(start).toISOString(), endAt: new Date(start + 86400_000).toISOString() };
}

// 提交打单重量:按 DB 当前状态权威判定 canShip
// body: { packageId, weightG }  weightG: 正整数克 1~50000
// canShip=true  → 重量已落库,前端继续拉面单打印并 markPrinted:
//                wait_stick → 待发运(称重打单完成)
// canShip=false → 不写重量不流转,message 返回拦截原因
router.post('/admin/api/order-process/scan-ship/submit', (req, res, next) => {
  try {
    const packageId = Number(req.body?.packageId);
    const weightG = Number(req.body?.weightG);
    if (!Number.isInteger(packageId) || packageId <= 0) {
      return res.status(400).json({ ok: false, message: 'packageId 必填' });
    }
    if (!Number.isInteger(weightG) || weightG < 1 || weightG > 50000) {
      return res.status(400).json({ ok: false, message: 'weightG 必须为 1~50000 的整数(克)' });
    }
    const r = orderPackageDao.scanShipSubmit(packageId, weightG);
    if (!r.found) return res.status(404).json({ ok: false, message: '包裹不存在' });
    // 称重落库后回填维护重量(仅空值时,有值不动;2026-09-19)
    try {
      const bf = orderPackageDao.backfillProductCache(packageId);
      if (bf.weightFilled || bf.purchaseFilled) {
        logger.info({ packageId, ...bf }, '[order-process] 自动回填采购价/重量(称重)');
      }
    } catch (e) {
      logger.warn({ packageId, err: e.message }, '[order-process] 回填采购价/重量失败(称重)');
    }
    const message = r.canShip
      ? ''
      : r.isIgnored
        ? '订单状态问题:已搁置'
        : SHIP_BLOCK_MESSAGES[r.operateStatus] || `订单状态问题:${r.operateStatus}`;
    res.json(
      ok({
        canShip: r.canShip,
        operateStatus: r.operateStatus,
        isIgnored: r.isIgnored,
        waybillPrintedAt: r.waybillPrintedAt,
        dispatchedAt: r.dispatchedAt,
        message,
      })
    );
  } catch (e) {
    next(e);
  }
});

// 更正重量:任意状态人工修正打单重量(2026-09-22 起解除"仅交运后"限制)
// 仅更新 op_package.weight,不改交运时间/状态;利润中国际配送(估)随之按新重量变化
// body: { packageId, weightG }  weightG: 正整数克 1~50000
router.post('/admin/api/order-process/scan-ship/correct-weight', (req, res, next) => {
  try {
    const packageId = Number(req.body?.packageId);
    const weightG = Number(req.body?.weightG);
    if (!Number.isInteger(packageId) || packageId <= 0) {
      return res.status(400).json({ ok: false, message: 'packageId 必填' });
    }
    if (!Number.isInteger(weightG) || weightG < 1 || weightG > 50000) {
      return res.status(400).json({ ok: false, message: 'weightG 必须为 1~50000 的整数(克)' });
    }
    const r = orderPackageDao.scanShipCorrectWeight(packageId, weightG);
    if (!r.found) return res.status(404).json({ ok: false, message: '包裹不存在' });
    res.json(ok({ updated: true, oldWeightG: r.oldWeightG, weightG }));
  } catch (e) {
    next(e);
  }
});

// 打单记录:今日/昨日已打单包裹(按打单时间 waybill_printed_at 北京时间日界切分,倒序;历史回退 dispatched_at)
// query: day=today|yesterday(默认 today), page(默认1), pageSize(默认20,≤500;前端不分页一次拉全量)
// 响应含:items(产品行)/purchaseLinks/weightG+weightSource(富化同 /list)
router.get('/admin/api/order-process/scan-ship/records', (req, res, next) => {
  try {
    const q = req.query || {};
    const day = q.day === 'yesterday' ? 'yesterday' : 'today';
    const { startAt, endAt } = beijingDayRangeUtc(day);
    const data = orderPackageDao.listPrintedPackages({
      startAt,
      endAt,
      page: q.page,
      pageSize: q.pageSize,
    });
    // 富化产品行 + 重量(与 /list 相同的聚合口径)
    const orderIds = data.packages.map((p) => p.ozonOrderId);
    const items = orderIds.length ? orderPackageDao.getItemsByOrderIds(orderIds) : [];
    const itemsByOrder = new Map();
    for (const it of items) {
      if (!itemsByOrder.has(it.ozonOrderId)) itemsByOrder.set(it.ozonOrderId, []);
      itemsByOrder.get(it.ozonOrderId).push(it);
    }
    const weightMap = orderPackageDao.getWeightsByPackageIds(data.packages.map((p) => p.id));
    for (const pkg of data.packages) {
      pkg.items = itemsByOrder.get(pkg.ozonOrderId) || [];
      const w = weightMap.get(pkg.id);
      if (w) {
        pkg.weightG = w.weightG;
        pkg.weightSource = w.source;
      }
    }
    data.day = day;
    data.range = { startAt, endAt };
    res.json(ok(data));
  } catch (e) {
    next(e);
  }
});

// ── 获取 Ozon 面单 PDF(打印标签)────────────────────────
// body: { packageIds: number[](≤20,须同店铺), refresh?: boolean, mode?: 'stream'|'url' }
// 行为:文件缓存优先,未命中调 Ozon /v2/posting/fbs/package-label 并落缓存
// 返回:mode=stream(默认)→ application/pdf;mode=url → { url, expiresIn }(供菜鸟打印组件拉取)
// 注:url 模式返回带 HMAC 签名的 10 分钟短时公开链接(见 GET /print/waybill/:token)
// 注:拉取成功不自动流转状态,前端打印成功后走 print-label 标记交运
router.post('/admin/api/order-process/package-label', async (req, res, next) => {
  try {
    const b = req.body || {};
    const ids = Array.isArray(b.packageIds) ? b.packageIds.map(Number).filter(Number.isInteger) : [];
    if (ids.length === 0) return res.status(400).json({ ok: false, message: 'packageIds 必填' });
    if (ids.length > 20) return res.status(400).json({ ok: false, message: '单次最多 20 个包裹(Ozon 上限)' });
    const rows = orderPackageDao.getPackagePostings(ids);
    if (rows.length !== ids.length) {
      const found = new Set(rows.map((r) => r.packageId));
      return res.status(400).json({ ok: false, message: `包裹不存在: ${ids.filter((i) => !found.has(i)).join(', ')}` });
    }
    const storeIds = [...new Set(rows.map((r) => r.storeId))];
    if (storeIds.length > 1) {
      return res.status(400).json({ ok: false, message: '不支持跨店铺混打,请逐个包裹打印' });
    }
    const storeId = storeIds[0];
    // 按前端传入的 ids 顺序确定 postingNumbers(与 Ozon 生成 PDF 的页序一致,供条码 zip 使用)
    const rowById = new Map(rows.map((r) => [r.packageId, r]));
    const postingNumbers = ids.map((id) => rowById.get(id)?.postingNumber).filter(Boolean);

    // 缓存优先(refresh=true 时强制重拉)
    let pdf = null;
    if (!b.refresh) {
      pdf = getWaybill(storeId, postingNumbers);
      if (pdf) {
        logger.info({ storeId, postings: postingNumbers.length, cacheHit: true }, '[package-label] 缓存命中');
      }
    }

    if (!pdf) {
      const store = (config.loadStores() || []).find((s) => s.id === storeId);
      if (!store) return res.status(400).json({ ok: false, message: `店铺 ${storeId} 不存在` });
      const started = Date.now();
      try {
        pdf = (await packageLabel(store, postingNumbers)).buffer;
      } catch (e) {
        const msg = e?.message || '';
        // Ozon 装配后 45-60s 才能出标签,未就绪返回 409 让前端引导重试
        if (/aren't ready/i.test(msg)) {
          return res.status(409).json({ ok: false, code: 'LABEL_NOT_READY', message: '面单尚未就绪(Ozon 装配后需 45-60 秒),请稍后重试' });
        }
        // Ozon 限制:仅 awaiting_deliver(待发货)状态货件可打印标签(实测 delivering/已取消等会报 INVALID_ARGUMENT)
        if (/INVALID_ARGUMENT/i.test(msg)) {
          return res.status(409).json({ ok: false, code: 'LABEL_NOT_AVAILABLE', message: 'Ozon 拒绝生成面单:仅"待发货(awaiting_deliver)"状态的订单可打印面单' });
        }
        throw e;
      }
      setWaybill(storeId, postingNumbers, pdf);
      logger.info(
        { storeId, postings: postingNumbers.length, cacheHit: false, durationMs: Date.now() - started },
        '[package-label] Ozon 拉取成功'
      );
    }

    // 回填面单条码映射(异步旁路,不阻塞打印;仅当存在未建映射的货件时解析 PDF)
    try {
      const missing = missingBarcodePostings(storeId, postingNumbers);
      if (missing.length) {
        backfillPostingBarcodes(storeId, postingNumbers, pdf)
          .then((n) => logger.info({ storeId, postings: postingNumbers.length, filled: n }, '[package-label] 条码映射回填完成'))
          .catch((e) => logger.warn({ err: e?.message, storeId }, '[package-label] 条码映射回填失败'));
      }
    } catch (e) {
      logger.warn({ err: e?.message, storeId }, '[package-label] 条码映射检查失败');
    }

    if (b.mode === 'url') {
      // 生成短时签名链接,供菜鸟打印组件(本地进程,无 JWT)直接 GET 拉取 PDF
      const token = signWaybillToken({ storeId, postings: postingNumbers, exp: Date.now() + WAYBILL_URL_TTL_MS });
      const base = `${req.protocol}://${req.get('host')}`;
      return res.json(ok({ url: `${base}/print/waybill/${token}`, expiresIn: WAYBILL_URL_TTL_MS / 1000 }));
    }
    sendPdf(res, postingNumbers.length, pdf);
  } catch (e) {
    next(e);
  }
});

// ── 面单公开链接(菜鸟打印组件拉取用)──────────────────────
// 组件是本地进程,无法带 Authorization;用 HMAC 签名 + 10 分钟过期的令牌保护
// (路径已在 auth.js PUBLIC_PATHS 前缀放行)
router.get('/print/waybill/:token', (req, res, next) => {
  try {
    const p = verifyWaybillToken(req.params.token);
    if (!p) return res.status(403).json({ ok: false, message: '面单链接无效或已过期,请重新打印' });
    const pdf = getWaybill(p.storeId, p.postings);
    if (!pdf) return res.status(404).json({ ok: false, message: '面单缓存不存在,请重新打印' });
    sendPdf(res, p.postings.length, pdf);
  } catch (e) {
    next(e);
  }
});

// 面单短链令牌:HMAC-SHA256(jwtSecret 复用),payload 含店铺/货件/过期时间
const WAYBILL_URL_TTL_MS = 10 * 60_000;
function signWaybillToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', config.jwtSecret).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verifyWaybillToken(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const expect = createHmac('sha256', config.jwtSecret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!Array.isArray(p.postings) || !p.storeId || Date.now() > p.exp) return null;
    return p;
  } catch {
    return null;
  }
}

function sendPdf(res, n, buffer) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="waybill-${n}.pdf"`);
  res.end(buffer);
}

// ── 手动触发增量同步(双接口:unfulfilled + list)──────────────
router.post('/admin/api/order-process/sync-run', async (req, res, next) => {
  try {
    if (isSyncing()) {
      return res.json(ok({ skipped: true, reason: '同步已在进行中' }));
    }
    // body.level 可选 fast(默认,未完成订单7天)|mid(近90天)|slow(近365天),与定时三级节奏同窗口
    const level = ['fast', 'mid', 'slow'].includes(req.body?.level) ? req.body.level : 'fast';
    // 异步执行,立即返回(同步全店铺可能耗时数分钟)
    runOrderSyncNow({ level, trigger: 'manual' })
      .then((r) => logger.info({ level, stores: r.stores?.length, durationMs: r.durationMs }, '[order-process] 增量同步完成'))
      .catch((e) => logger.error({ err: e?.message }, '[order-process] 增量同步失败'));
    res.json(ok({ started: true, type: 'incremental', level }));
  } catch (e) {
    next(e);
  }
});

// ── 手动触发全量同步(仅 /v4/posting/fbs/list)──────────────
// body:
//   { sinceDays: 1|7|30|90 }                —— 快捷天数,后端计算 since
//   { since: ISO, to: ISO }                  —— 自定义起止(优先级高于 sinceDays)
// 时区:since/to 按 ISO 字符串直传;sinceDays 由后端按当前 UTC 计算
router.post('/admin/api/order-process/sync-all-list', async (req, res, next) => {
  try {
    if (isSyncing()) {
      return res.json(ok({ skipped: true, reason: '同步已在进行中' }));
    }
    const b = req.body || {};
    const hasCustom = !!(b.since && b.to);
    const sinceDays = Number(b.sinceDays);
    if (!hasCustom && (!Number.isInteger(sinceDays) || sinceDays < 1 || sinceDays > 365)) {
      return res.status(400).json({ ok: false, message: '请提供 sinceDays(1-365) 或 since/to 时间段' });
    }
    const opts = hasCustom ? { since: String(b.since), to: String(b.to) } : { sinceDays };
    runSyncAllList(opts)
      .then((r) => logger.info({ stores: r.stores?.length, durationMs: r.durationMs, since: r.since, to: r.to }, '[order-process] 全量list同步完成'))
      .catch((e) => logger.error({ err: e?.message }, '[order-process] 全量list同步失败'));
    res.json(ok({ started: true, type: 'all-list', ...opts }));
  } catch (e) {
    next(e);
  }
});

// ── 同步状态(布尔 + cursors,轻量)─────────────────────────
router.get('/admin/api/order-process/sync-status', (_req, res) => {
  res.json(ok({ syncing: isSyncing(), cursors: orderPackageDao.getSyncCursors() }));
});

// ── 同步进度(详细:店铺数/当前店/页/已拉订单数/耗时)──────
// 前端每秒轮询,驱动进度条更新;完成后保留 finishedAt,前端展示完成态+关闭按钮
router.get('/admin/api/order-process/sync-progress', (_req, res) => {
  res.json(ok(getSyncProgress()));
});

// ── 关闭已完成进度(用户点关闭按钮触发)──────────────────────
// 仅在 active=false 时可清空;同步进行中调用返回 cleared=false
router.post('/admin/api/order-process/sync-progress/dismiss', (_req, res) => {
  res.json(ok(clearSyncProgress()));
});

// ── 同步结果历史日志(2026-10,持久化可回溯)────────────────────
// 每次同步每店铺一行,倒序返回;query: limit(默认50,上限500)/storeId/trigger
router.get('/admin/api/order-process/sync-logs', (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500);
  const storeId = String(req.query.storeId || '');
  const trigger = String(req.query.trigger || '');
  const logs = orderPackageDao.getOrderSyncLogs({ limit, storeId, trigger });
  res.json(ok({ logs }));
});

// ── 手动触发应计同步 ────────────────────────────────────────
// body:
//   { mode: 'backfill', sinceDays: 210 }  —— 存量回补(窗口内全部已完成/已取消)
//   { mode: 'packages', packageIds: [1,2] } —— 单包裹刷新(详情弹窗"刷新应计"按钮)
//   {}                                     —— 增量待拉(与定时同步同一清单逻辑)
// 注:与订单同步互不阻塞;单店铺失败不影响其余店铺
router.post('/admin/api/order-process/accrual-sync', async (req, res, next) => {
  try {
    const b = req.body || {};
    const mode = ['pending', 'backfill', 'packages'].includes(b.mode) ? b.mode : 'pending';
    if (mode === 'backfill') {
      const d = Number(b.sinceDays);
      if (!Number.isInteger(d) || d < 1 || d > 365) {
        return res.status(400).json({ ok: false, message: 'backfill 模式需提供 sinceDays(1-365)' });
      }
    }
    if (mode === 'packages') {
      const ids = Array.isArray(b.packageIds) ? b.packageIds.map(Number).filter(Number.isInteger) : [];
      if (ids.length === 0) {
        return res.status(400).json({ ok: false, message: 'packages 模式需提供 packageIds' });
      }
    }
    const r = await runAccrualSync({
      mode,
      sinceDays: b.sinceDays,
      packageIds: b.packageIds,
      storeId: b.storeId,
    });
    logger.info({ mode: r.mode, totalPackages: r.totalPackages, totalAccrualRows: r.totalAccrualRows }, '[order-process] 应计同步完成');
    res.json(ok(r));
  } catch (e) {
    next(e);
  }
});

// ── by-day 应计同步(2026-09-24,主数据源)─────────────────────
// POST body: { days?: number }  —— 手动触发一轮(默认 35 天窗口,1-120)
// 定时任务每 24h 自动跑;此路由供部署后验证/按需补拉
router.post('/admin/api/order-process/accrual-byday-sync', async (req, res, next) => {
  try {
    const b = req.body || {};
    let days = Number(b.days);
    if (!Number.isInteger(days) || days < 1 || days > 120) days = 35;
    const r = await runAccrualByDaySync({ days });
    logger.info({ days, ...r }, '[order-process] by-day 应计同步完成');
    res.json(ok(r));
  } catch (e) {
    next(e);
  }
});

// GET ?from=YYYY-MM-DD&to=YYYY-MM-DD&store_id= —— 费用类型分布 + 收入侧汇总(对账/报表)
router.get('/admin/api/order-process/accrual-byday-stats', (req, res, next) => {
  try {
    const { from, to, store_id: storeId } = req.query || {};
    const r = getBydayStats({
      from: /^\d{4}-\d{2}-\d{2}$/.test(from || '') ? from : undefined,
      to: /^\d{4}-\d{2}-\d{2}$/.test(to || '') ? to : undefined,
      storeId: storeId || undefined,
    });
    res.json(ok(r));
  } catch (e) {
    next(e);
  }
});

// ── RUB→CNY 汇率(读/写)─────────────────────────────────────
// GET  → { rate, updatedAt, source } | null(未配置)
// POST → body: { rate: number } 写 app_config.rub_cny_rate
router.get('/admin/api/order-process/rub-rate', (_req, res) => {
  res.json(ok(resolveRubCnyRate()));
});

// ── 单订单强制同步(用户点击"同步"按钮触发)─────────────────────
// POST body: { packageId: number }
// 流程:/v3/posting/fbs/get 拉最新订单状态(无时间窗口限制) + 强拉应计项目(无 24h 限制)
// 返回 { ok, postingNumber, orderSynced, accrualRows, statusBefore, statusAfter }
router.post('/admin/api/order-process/sync-package', async (req, res, next) => {
  try {
    const id = Number(req.body?.packageId);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ ok: false, message: 'packageId 必须为正整数' });
    }
    const r = await syncSinglePackage(id);
    logger.info(
      { packageId: id, postingNumber: r.postingNumber, orderSynced: r.orderSynced, accrualRows: r.accrualRows },
      '[order-process] 单订单同步完成'
    );
    res.json(ok(r));
  } catch (e) {
    // 友好错误:店铺未配置凭据 / 单号不存在 / Ozon 接口错
    const msg = e?.message || String(e);
    const status = /未配置|未找到|必须为/.test(msg) ? 400 : 502;
    logger.warn({ err: msg, packageId: req.body?.packageId }, '[order-process] 单订单同步失败');
    res.status(status).json({ ok: false, message: msg });
  }
});

// ── 订单操作日志(2026-11)────────────────────────────────────
// GET  /admin/api/order-process/logs    按订单查询操作日志(时间倒序,供详情页时间线/排查)
// POST /admin/api/order-process/logs    写入日志(安卓扫描入库上报客户端事件用)
// 业务接口自身的日志在各路由内埋点(logOrderAction);此 POST 主要供安卓端上报扫码链路事件。
router.get('/admin/api/order-process/logs', (req, res, next) => {
  try {
    const q = req.query || {};
    const where = [];
    const params = [];
    const push = (cond, val) => {
      if (val != null && val !== '') {
        where.push(cond);
        params.push(val);
      }
    };
    const pkgId = q.packageId != null && q.packageId !== '' ? Number(q.packageId) : NaN;
    push('package_id = ?', Number.isInteger(pkgId) && pkgId > 0 ? pkgId : null);
    push('posting_number = ?', q.postingNumber);
    push('store_id = ?', q.storeId);
    push('action = ?', q.action);
    push('result = ?', q.result);
    push('source = ?', q.source);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const page = Math.max(1, Number(q.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(q.pageSize) || 50));
    const total = db.prepare(`SELECT COUNT(*) AS n FROM op_order_log ${whereSql}`).get(...params).n;
    const list = db.prepare(
      `SELECT id, package_id AS packageId, posting_number AS postingNumber, store_id AS storeId,
              action, action_name AS actionName, result, message, detail, source, operator, ip, created_at AS createdAt
         FROM op_order_log ${whereSql}
        ORDER BY id DESC LIMIT ? OFFSET ?`
    ).all(...params, pageSize, (page - 1) * pageSize);
    res.json(ok({ list, total, page, pageSize }));
  } catch (e) {
    next(e);
  }
});

router.post('/admin/api/order-process/logs', (req, res, next) => {
  try {
    const b = req.body || {};
    const action = String(b.action || '').trim();
    if (!action) {
      return res.status(400).json({ ok: false, message: 'action 必填' });
    }
    // 安卓端部分路径(如记录重试)未带 storeId 时,由 packageId 自动补全店铺(2026-11-08)
    let storeId = b.storeId;
    if (!storeId && b.packageId != null && b.packageId !== '') {
      const pid = Number(b.packageId);
      if (Number.isInteger(pid) && pid > 0) {
        const row = db
          .prepare(
            `SELECT o.store_id AS storeId FROM op_package p JOIN op_ozon_order o ON o.id = p.ozon_order_id WHERE p.id = ?`
          )
          .get(pid);
        if (row?.storeId) storeId = row.storeId;
      }
    }
    logOrderAction({
      packageId: b.packageId,
      postingNumber: b.postingNumber,
      storeId,
      action,
      actionName: b.actionName,
      result: b.result,
      message: b.message,
      detail: b.detail,
      source: ['web', 'android', 'system'].includes(b.source) ? b.source : 'android',
      operator: req.user?.phone || 'system',
      ip: req.ip || req.socket?.remoteAddress || null,
    });
    res.json(ok({ logged: true }));
  } catch (e) {
    next(e);
  }
});

// ── 入库后面单条码/PDF 预取(2026-11-10)────────────────────────
// 入库成功(Ozon 状态进入 awaiting_registration/awaiting_deliver)后 fire-and-forget
// 拉取面单 PDF → 解析下条码 → 写入 op_posting_barcode,并缓存 PDF 到 waybill-cache。
// 目的:扫描打单时本地条码/PDF 已就绪——扫码秒命中(findPostingByBarcode)、
// 打印面单免 Ozon 等待(getWaybill 直接 cacheHit)。
// packageLabel 对 awaiting_registration(面单装配 45-60s)抛 "aren't ready",
// 因此需延迟重试:15s × 最多 10 次(约 2.5 分钟覆盖);全局并发 3,超出排队。
const BARCODE_PREFETCH_RETRY_INTERVAL_MS = 15 * 1000;
const BARCODE_PREFETCH_MAX_RETRIES = 10;
// 2026-11-16:并发从 3 降到 1,且任务间隔 1s——Ozon package-label/create 限速按秒,
// 原 3 并发连续入库时同一秒发起多个 create 触发 429(面单预取失败)。
const BARCODE_PREFETCH_MAX_CONCURRENCY = 1;
const BARCODE_PREFETCH_INTERVAL_MS = 1000;

// key: `${storeId}|${postingNumber}` → { retries, timer? }(存在=预取中/已调度重试,用于去重)
const barcodePrefetchState = new Map();
let barcodePrefetchActive = 0; // 当前占用并发槽的任务数
const barcodePrefetchQueue = []; // 等待并发槽的任务 { storeId, postingNumber, key }

// 对外入口:fire-and-forget 触发(入库成功路径调用,不阻塞响应)
function fireAndForgetBarcodePrefetch(storeId, postingNumber) {
  if (!storeId || !postingNumber) return;
  enqueueBarcodePrefetch(String(storeId), String(postingNumber), 0);
}

function enqueueBarcodePrefetch(storeId, postingNumber, retries) {
  const key = `${storeId}|${postingNumber}`;
  if (barcodePrefetchState.has(key)) return; // 已预取中/已调度重试 → 去重
  barcodePrefetchState.set(key, { retries });
  barcodePrefetchQueue.push({ storeId, postingNumber, key });
  pumpBarcodePrefetch();
}

function pumpBarcodePrefetch() {
  while (barcodePrefetchActive < BARCODE_PREFETCH_MAX_CONCURRENCY && barcodePrefetchQueue.length) {
    const job = barcodePrefetchQueue.shift();
    barcodePrefetchActive += 1;
    runBarcodePrefetch(job).finally(() => {
      barcodePrefetchActive -= 1;
      // 2026-11-16:任务间隔 1s 再启动下一个,避免触发 Ozon 每秒限速(429)
      setTimeout(pumpBarcodePrefetch, BARCODE_PREFETCH_INTERVAL_MS);
    });
  }
}

async function runBarcodePrefetch({ storeId, postingNumber, key }) {
  try {
    const outcome = await doBarcodePrefetch(storeId, postingNumber);
    if (outcome !== 'retry') {
      barcodePrefetchState.delete(key); // success / abort → 清理;retry 由定时器保留并重试
    }
  } catch (e) {
    // 意外错误:不重试,清理(打印时现有兜底)
    barcodePrefetchState.delete(key);
    logger.warn({ storeId, postingNumber, err: e?.message }, '[barcode-prefetch] 预取异常');
  }
}

// 执行一次预取;返回 'success' | 'retry' | 'abort'
async function doBarcodePrefetch(storeId, postingNumber) {
  // 本地已有条码映射 → 无需预取(幂等)
  const existing = db
    .prepare(
      `SELECT 1 FROM op_posting_barcode
       WHERE store_id = ? AND posting_number = ? AND lower_barcode IS NOT NULL`
    )
    .get(storeId, postingNumber);
  if (existing) return 'success';

  const store = (config.loadStores() || []).find((s) => s.id === storeId);
  if (!store || !store?.sync_credentials?.clientId) return 'abort';

  try {
    const { buffer } = await packageLabel(store, [postingNumber]);
    // ① 缓存面单 PDF(打印时 getWaybill 直接命中)
    try {
      setWaybill(storeId, [postingNumber], buffer);
    } catch (cacheErr) {
      logger.warn({ storeId, postingNumber, err: cacheErr?.message }, '[barcode-prefetch] PDF 缓存失败');
    }
    // ② 解析下条码并回填映射(扫描打单扫码用)
    const barcodes = await extractWaybillBarcodes(buffer);
    const bc = barcodes?.[0];
    if (bc) {
      upsertPostingBarcode({ storeId, postingNumber, lowerBarcode: bc, fetchedAt: new Date().toISOString() });
      logger.info({ storeId, postingNumber }, '[barcode-prefetch] 面单条码预取成功');
    }
    return 'success';
  } catch (e) {
    const msg = e?.message || String(e);
    if (/aren't ready/i.test(msg)) {
      scheduleBarcodePrefetchRetry(storeId, postingNumber);
      return 'retry';
    }
    // 状态不允许(INVALID_ARGUMENT)/其他错误:放弃,不重试(打印时现有兜底)
    logger.info({ storeId, postingNumber, err: msg }, '[barcode-prefetch] 面单预取放弃(非未就绪错误)');
    return 'abort';
  }
}

function scheduleBarcodePrefetchRetry(storeId, postingNumber) {
  const key = `${storeId}|${postingNumber}`;
  const st = barcodePrefetchState.get(key);
  if (!st) return;
  if (st.retries >= BARCODE_PREFETCH_MAX_RETRIES) {
    barcodePrefetchState.delete(key);
    logger.info({ storeId, postingNumber, retries: st.retries }, '[barcode-prefetch] 重试次数耗尽,放弃预取');
    return;
  }
  st.retries += 1;
  st.timer = setTimeout(() => {
    // 先清 state,让 enqueue 可重新入队(带已累计的 retries)
    const cur = barcodePrefetchState.get(key);
    if (!cur) return;
    const retries = cur.retries;
    barcodePrefetchState.delete(key);
    enqueueBarcodePrefetch(storeId, postingNumber, retries);
  }, BARCODE_PREFETCH_RETRY_INTERVAL_MS);
  if (st.timer.unref) st.timer.unref(); // 不阻止进程退出
}

// ── 入库(2026-09-15)─────────────────────────────────────────
// POST body: { packageId: number }
// 调 Ozon /v4/posting/fbs/ship 搜集订单(不拆分:单 package 含全部商品),UI 名"入库"
// 实测结论(测试货件 52800136-0155-1):
//   1. products[].product_id 传 posting products[].sku 的值;
//      用 /v3/product/info/list 按 sku 反查的商品主 id 会报 UNKNOWN_PRODUCT_DEFINED
//   2. HTTP 200 不代表入库成功,须再 get 校验:状态离开 awaiting_packaging 且 substatus≠ship_failed
//      (实测成功后状态 awaiting_packaging → awaiting_registration 待注册面单)
//   3. 仅 Ozon awaiting_packaging 可入库;awaiting_registration/awaiting_deliver 视为已入库(幂等)
// 前置(2026-11 新流程):本地 operate_status 必须为 wait_stock(待入库,已采购)。
//   未采购(wait_process)不可入库——必须采购后才可入库。
// 2026-10-23:解除搁置订单入库限制(前端二次弹窗确认,保持搁置标记)
function markStocked(packageId) {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE op_package
        SET operate_status = CASE WHEN operate_status = 'wait_stock' THEN 'wait_stick' ELSE operate_status END,
            stocked_at = CASE WHEN operate_status = 'wait_stock' THEN ? ELSE stocked_at END,
            gmt_modified = ?
      WHERE id = ?`
  ).run(now, now, packageId);
}
router.post('/admin/api/order-process/ship', async (req, res, next) => {
  let row = null; // 提升到 try 外:catch 中引用 row?.postingNumber 避免 ReferenceError(2026-11-10)
  try {
    const packageId = Number(req.body?.packageId);
    if (!Number.isInteger(packageId) || packageId <= 0) {
      return res.status(400).json({ ok: false, message: 'packageId 必须为正整数' });
    }
    row = db
      .prepare(
        `SELECT p.id, p.operate_status AS operateStatus, p.is_ignored AS isIgnored,
                o.posting_number AS postingNumber, o.store_id AS storeId
         FROM op_package p JOIN op_ozon_order o ON o.id = p.ozon_order_id
         WHERE p.id = ?`
      )
      .get(packageId);
    if (!row || !row.postingNumber || !row.storeId) {
      logOrderAction({
        packageId,
        action: 'ship',
        actionName: '入库',
        result: 'failed',
        message: `未找到 packageId=${packageId} 对应的订单`,
        source: 'web',
      });
      return res.status(404).json({ ok: false, message: `未找到 packageId=${packageId} 对应的订单` });
    }
    // 新流程(2026-11):必须采购后才可入库——仅 wait_stock(待入库)可操作
    if (row.operateStatus !== 'wait_stock') {
      // 2026-11-08(安卓扫描入库反馈):本地已入库(入库成功已推进到待打单及之后)时幂等返回已入库,
      // 避免重复扫描已入库订单报错、刷失败记录。wait_process(未采购)/cancelled 等仍按错误处理。
      const stockedLocalStates = new Set(['wait_stick', 'wait_dispatch', 'dispatching', 'delivering', 'signed']);
      if (stockedLocalStates.has(row.operateStatus)) {
        logOrderAction({
          packageId, postingNumber: row.postingNumber, storeId: row.storeId,
          action: 'ship',
          actionName: '入库',
          result: 'success',
          message: `本地已是 ${row.operateStatus},按已入库幂等处理`,
          source: 'web',
        });
        return res.json(ok({ alreadyShipped: true, ozonStatus: 'awaiting_registration', localStatus: row.operateStatus }));
      }
      logOrderAction({
        packageId, postingNumber: row.postingNumber, storeId: row.storeId,
        action: 'ship',
        actionName: '入库',
        result: 'failed',
        message: `订单状态 ${row.operateStatus} 不可入库(仅「待入库」状态可入库)`,
        source: 'web',
      });
      return res.status(400).json({
        ok: false,
        message: `订单状态 ${row.operateStatus} 不可入库(仅「待入库」状态可入库,请先提交采购信息)`,
      });
    }
    const store = (config.loadStores() || []).find((s) => s.id === row.storeId);
    if (!store || !store?.sync_credentials?.clientId) {
      logOrderAction({
        packageId, postingNumber: row.postingNumber, storeId: row.storeId,
        action: 'ship',
        actionName: '入库',
        result: 'failed',
        message: `店铺 ${row.storeId} 未配置 sync_credentials`,
        source: 'web',
      });
      return res.status(400).json({ ok: false, message: `店铺 ${row.storeId} 未配置 sync_credentials,无法直连 Ozon` });
    }

    // 1) 实时拉取 Ozon 状态(不用本地缓存,防过期)
    const g1 = await postingFbsGet(store, row.postingNumber);
    const p1 = g1?.result;
    const ozonStatus = p1?.status || '';
    // 已入库/已进入后续流转:本地 wait_stock 时推进本地状态(2026-11-28 修复:
    // 扫描入库提示已入库但扫描打单仍待入库——缓存状态与本地状态不一致时由这里兜底校准)
    const POST_STOCK_STATUSES = new Set([
      'awaiting_registration', 'awaiting_deliver', 'delivering', 'driver_pickup', 'delivered',
    ]);
    if (POST_STOCK_STATUSES.has(ozonStatus)) {
      orderPackageDao.syncPosting(store.id, p1); // 顺带校准本地状态
      markStocked(packageId); // 本地推进:待入库 → 待打单
      // 2026-11-10:状态已入库,后台预取面单 PDF/条码(扫描打单加速,fire-and-forget)
      if (ozonStatus === 'awaiting_registration' || ozonStatus === 'awaiting_deliver') {
        fireAndForgetBarcodePrefetch(row.storeId, row.postingNumber);
      }
      logOrderAction({
        packageId, postingNumber: row.postingNumber, storeId: row.storeId,
        action: 'ship',
        actionName: '入库',
        result: 'success',
        message: `Ozon 已是 ${ozonStatus} 状态,按已入库幂等处理`,
        detail: { ozonStatus, substatus: p1?.substatus || null },
        source: 'web',
      });
      return res.json(ok({ alreadyShipped: true, ozonStatus, substatus: p1?.substatus || null }));
    }
    if (ozonStatus !== 'awaiting_packaging') {
      logOrderAction({
        packageId, postingNumber: row.postingNumber, storeId: row.storeId,
        action: 'ship',
        actionName: '入库',
        result: 'failed',
        message: ozonStatus === 'cancelled' ? 'Ozon 订单已取消,不能入库' : `Ozon 当前状态 ${ozonStatus || '(未知)'} 不可入库`,
        detail: { ozonStatus },
        source: 'web',
      });
      return res.status(400).json({
        ok: false,
        message:
          ozonStatus === 'cancelled'
            ? 'Ozon 订单已取消,不能入库'
            : `Ozon 当前状态 ${ozonStatus || '(未知)'} 不可入库(仅待入库状态可操作)`,
      });
    }

    // 2) 构造商品清单:product_id 传 posting 的 sku 值(实测口径)
    const products = (p1?.products || [])
      .map((x) => ({ product_id: x.sku ? Number(x.sku) : null, quantity: Number(x.quantity) || 1 }))
      .filter((x) => x.product_id);
    if (!products.length) {
      logOrderAction({
        packageId, postingNumber: row.postingNumber, storeId: row.storeId,
        action: 'ship',
        actionName: '入库',
        result: 'failed',
        message: '订单商品清单为空(缺少 sku),无法入库',
        source: 'web',
      });
      return res.status(400).json({ ok: false, message: '订单商品清单为空(缺少 sku),无法入库' });
    }

    // 3) 调 ship(不拆分:单 package 全部商品)
    // 2026-10-29:竞态容错——ship 瞬间 Ozon 状态已离开 awaiting_packaging(通常另一请求已入库成功/
    //   后台已流转)会返回 400:HAS_INCORRECT_STATUS。此时重查最新状态:已进入入库后状态链则按
    //   "已入库"幂等返回(不再误报失败),已取消则明确提示,其余状态透出冲突原因。
    try {
      await postingFbsShip(store, row.postingNumber, products);
    } catch (shipErr) {
      const shipMsg = shipErr?.message || String(shipErr);
      if (!shipMsg.includes('HAS_INCORRECT_STATUS')) throw shipErr; // 其他错误原样上抛
      let reGet = null;
      try {
        reGet = await postingFbsGet(store, row.postingNumber);
      } catch { /* 重查失败则按未知状态处理 */ }
      const pNow = reGet?.result;
      const stNow = pNow?.status || '';
      if (stNow === 'cancelled' || stNow === 'not_accepted') {
        logOrderAction({
          packageId, postingNumber: row.postingNumber, storeId: row.storeId,
          action: 'ship',
          actionName: '入库',
          result: 'failed',
          message: 'Ozon 订单已取消,不能入库(HAS_INCORRECT_STATUS 竞态)',
          detail: { ozonStatus: stNow },
          source: 'web',
        });
        return res.status(400).json({ ok: false, message: 'Ozon 订单已取消,不能入库' });
      }
      if (['awaiting_registration', 'awaiting_deliver', 'delivering', 'driver_pickup', 'delivered'].includes(stNow)) {
        if (pNow) orderPackageDao.syncPosting(store.id, pNow); // 校准本地 Ozon 状态,前端刷新后按钮自然隐藏
        markStocked(packageId); // 本地推进:待入库 → 待打单
        // 2026-11-10:竞态已入库,后台预取面单 PDF/条码(仅待发运前状态可打印面单)
        if (stNow === 'awaiting_registration' || stNow === 'awaiting_deliver') {
          fireAndForgetBarcodePrefetch(row.storeId, row.postingNumber);
        }
        logger.info(
          { packageId, postingNumber: row.postingNumber, status: stNow, substatus: pNow?.substatus || null },
          '[order-process] 入库竞态已入库(HAS_INCORRECT_STATUS),幂等返回'
        );
        logOrderAction({
          packageId, postingNumber: row.postingNumber, storeId: row.storeId,
          action: 'ship',
          actionName: '入库',
          result: 'success',
          message: '入库竞态已入库(HAS_INCORRECT_STATUS),按已入库幂等返回',
          detail: { ozonStatus: stNow, substatus: pNow?.substatus || null },
          source: 'web',
        });
        return res.json(ok({ alreadyShipped: true, ozonStatus: stNow, substatus: pNow?.substatus || null }));
      }
      logOrderAction({
        packageId, postingNumber: row.postingNumber, storeId: row.storeId,
        action: 'ship',
        actionName: '入库',
        result: 'failed',
        message: `Ozon 当前状态 ${stNow || '(未知)'} 不可入库(HAS_INCORRECT_STATUS)`,
        detail: { ozonStatus: stNow },
        source: 'web',
      });
      return res.status(400).json({
        ok: false,
        message: `Ozon 当前状态 ${stNow || '(未知)'} 不可入库(入库仅限待入库状态),请刷新后重试`,
      });
    }

    // 4) 轮询 get 校验(200 不代表成功;Ozon 状态变更是异步的,实测常需数十秒,
    //    2026-09-17 由单次校验改为最多 5 次 × 3s ≈15s,期间状态离开 awaiting_packaging 即生效)
    let p2 = null;
    let newStatus = '';
    let newSub = '';
    for (let i = 0; i < 5; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 3000));
      const g2 = await postingFbsGet(store, row.postingNumber);
      p2 = g2?.result;
      newStatus = p2?.status || '';
      newSub = p2?.substatus || '';
      if (newSub === 'ship_failed') break;
      if (newStatus !== 'awaiting_packaging') break; // 已离开待入库 → 生效
    }
    if (newSub === 'ship_failed') {
      logger.warn({ packageId, postingNumber: row.postingNumber, newStatus, newSub }, '[order-process] 入库失败(ship_failed)');
      logOrderAction({
        packageId, postingNumber: row.postingNumber, storeId: row.storeId,
        action: 'ship',
        actionName: '入库',
        result: 'failed',
        message: '入库失败:Ozon 返回 ship_failed',
        detail: { newStatus, newSub },
        source: 'web',
      });
      return res.status(502).json({
        ok: false,
        message: `入库失败:Ozon 返回 ship_failed,请检查商品清单(SKU/数量)或稍后重试`,
      });
    }
    if (newStatus === 'awaiting_packaging') {
      // 指令已受理但 Ozon 状态尚未变更(异步延迟):不再误报失败,返回软成功;
      // 本地状态不动,由订单同步(fast 轮/手动同步)自动校准
      logger.warn({ packageId, postingNumber: row.postingNumber }, '[order-process] 入库指令已提交,Ozon 状态变更中');
      logOrderAction({
        packageId, postingNumber: row.postingNumber, storeId: row.storeId,
        action: 'ship',
        actionName: '入库',
        result: 'pending',
        message: '入库指令已提交,Ozon 状态变更中',
        detail: { newStatus, newSub },
        source: 'web',
      });
      return res.json(ok({ pending: true, ozonStatus: newStatus, substatus: newSub || null }));
    }

    // 5) 成功:同步最新 posting 落库(校准本地 Ozon 状态)+ 推进本地 待入库 → 待打单
    orderPackageDao.syncPosting(store.id, p2);
    markStocked(packageId);
    // 2026-11-10:入库成功,后台预取面单 PDF/条码(扫描打单加速,fire-and-forget)
    fireAndForgetBarcodePrefetch(row.storeId, row.postingNumber);
    logger.info({ packageId, postingNumber: row.postingNumber, newStatus, newSub }, '[order-process] 入库成功');
    logOrderAction({
      packageId, postingNumber: row.postingNumber, storeId: row.storeId,
      action: 'ship',
      actionName: '入库',
      result: 'success',
      message: '入库成功',
      detail: { newStatus, newSub },
      source: 'web',
    });
    // 6) 入库飞书通知(2026-09-22):入库动作本地直发,不再依赖 Ozon STATE_CHANGED 推送——
    //    webhook 停推期间 71 单入库通知丢失的教训;2026-10-16 去重重构后,
    //    原子 claim/release 已收敛到 notifyPostingEvent 内部,与 webhook/轮询兜底共用
    //    feishu_stocking_notified_at 标记。异步发送不阻塞响应,发送失败内部自动释放标记
    Promise.resolve(
      notifyPostingEvent('TYPE_STATE_CHANGED', {
        posting_number: row.postingNumber,
        seller_id: Number(store.company_id),
        changed_state_date: new Date().toISOString(),
        new_state: 'posting_awaiting_registration',
      }, 'manual')
    ).catch((e) => logger.warn({ err: e?.message, postingNumber: row.postingNumber }, '[order-process] 入库通知发送失败'));
    res.json(ok({ alreadyShipped: false, ozonStatus: newStatus, substatus: newSub || null }));
  } catch (e) {
    const msg = e?.message || String(e);
    const status = /必填|必须为|未配置|不能|不可|尚未/.test(msg) ? 400 : 502;
    logger.warn({ err: msg, packageId: req.body?.packageId }, '[order-process] 入库失败');
    logOrderAction({
      packageId: req.body?.packageId,
      postingNumber: row?.postingNumber,
      storeId: row?.storeId,
      action: 'ship',
      actionName: '入库',
      result: 'failed',
      message: `Ozon 入库失败:${msg}`,
      source: 'web',
    });
    res.status(status).json({ ok: false, message: `Ozon 入库失败:${msg}` });
  }
});

// ── 货运创建(FBS 发运,2026-10-29)────────────────────────────
// 入库完成后走"创建发运"流程:配送方式 → 创建发运 → 查看/调整货件 →
// 设置快递员联系方式(OGL 上门取件) → 确认发运 → 打面单/货位标签。
// 接口封装见 services/ozon-opi.js「FBS 货运创建(Carriage)API 封装」;
// 流程文档见 docs/ozon-api/05-FBS订单与配送.md「FBS配送」。
function requireCarriageStore(req) {
  const storeId = req.body?.storeId;
  const store = (config.loadStores() || []).find((s) => s.id === storeId);
  if (!store || !store?.sync_credentials?.clientId) {
    throw new ApiError(ErrorCode.VALIDATION_ERROR, `店铺 ${storeId} 未配置 sync_credentials,无法直连 Ozon`);
  }
  return store;
}
function carriageHandleError(e, req, res, action) {
  let msg = e?.message || String(e);
  let status = /必填|必须为|未配置|不能|不可|尚未/.test(msg) ? 400 : 502;
  // 2026-11-02:Ozon 明确错误码 → 可读提示(OGL 上门取件确认发运前必须先保存快递员联系方式)
  const ozonBody = e?.details?.body;
  const ozonCode = ozonBody?.message || ozonBody?.code || '';
  if (String(ozonCode).includes('COURIER_CONTACT_REQUIRE') || String(msg).includes('COURIER_CONTACT_REQUIRE')) {
    msg = '请先保存快递员联系方式(联系电话+取件地址),再确认发运';
    status = 400;
  }
  logger.warn({ err: msg, storeId: req.body?.storeId }, `[order-process] ${action}失败`);
  res.status(status).json({ ok: false, message: `Ozon ${action}失败:${msg}` });
}

// 拉取发运货件列表并刷新本地"货件↔发运单"关联(2026-11-02)
// 写路径(create/set-postings 成功)异步调用;任何异常只记日志,不阻塞主流程。
async function refreshCarriagePostingLink(store, carriageId, meta = {}) {
  try {
    const postings = [];
    let cursor = '';
    let guard = 0;
    do {
      const page = await carriagePostingList(store, carriageId, { cursor, limit: 100 });
      for (const p of page?.postings || []) {
        if (p?.posting_number) postings.push(p);
      }
      cursor = page?.cursor || '';
      guard += 1;
      if (guard > 50) break; // 防死循环(单发运最多 5000 条)
    } while (cursor);
    syncCarriagePostings(store.id, carriageId, postings, {
      deliveryMethodId: meta.deliveryMethodId,
      departureDate: meta.departureDate,
    });
    logger.info(
      { storeId: store.id, carriageId, count: postings.length },
      '[order-process] 刷新货件-发运单关联完成'
    );
  } catch (e) {
    logger.warn({ err: e?.message, storeId: store.id, carriageId }, '[order-process] 刷新货件-发运单关联失败');
  }
}

// 归属过滤(2026-11-09):Ozon 货件若已在其他发运单有活跃 ozon 关联,且当前发运单无该货件记录,
// 默认保持旧发运单归属,从当前发运单展示/同步中排除;并返回跨发运单货件信息供前端提示补发。
// 补发确认后(当前发运单已有该货件活跃行)不再排除,两个发运单同时展示。
// 跨发运单货件查询(2026-11-09):返回给定货件列表中,已在发运单有活跃关联的货件及归属发运单。
// 用于创建发运/添加货件时提示"该货件已在其他发运单,是否补发";excludeCarriageId 排除当前发运单。
function findPostingsInOtherCarriages(storeId, postings, excludeCarriageId) {
  const list = Array.isArray(postings) ? postings : [];
  const numbers = [...new Set(list.map((p) => String(p?.posting_number || '').trim()).filter(Boolean))];
  if (!numbers.length) return [];
  const ph = numbers.map(() => '?').join(',');
  const args = [String(storeId), ...numbers];
  let sql =
    `SELECT posting_number AS postingNumber, carriage_id AS carriageId, source
     FROM op_carriage_posting
     WHERE store_id = ? AND removed_at IS NULL AND posting_number IN (${ph})`;
  if (excludeCarriageId) {
    sql += ` AND carriage_id != ?`;
    args.push(Number(excludeCarriageId));
  }
  return db.prepare(sql).all(...args);
}

function resolvePostingsForCarriage(storeId, carriageId, postings) {
  const list = Array.isArray(postings) ? postings : [];
  if (!list.length) return { postings: list, crossCarriagePostings: [] };
  const numbers = [...new Set(list.map((p) => String(p?.posting_number || '').trim()).filter(Boolean))];
  if (!numbers.length) return { postings: list, crossCarriagePostings: [] };
  const ph = numbers.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT cp.posting_number AS postingNumber, cp.carriage_id AS carriageId
       FROM op_carriage_posting cp
       WHERE cp.store_id = ? AND cp.source = 'ozon' AND cp.removed_at IS NULL
         AND cp.carriage_id != ?
         AND cp.posting_number IN (${ph})
         AND NOT EXISTS (
           SELECT 1 FROM op_carriage_posting me
           WHERE me.store_id = cp.store_id AND me.posting_number = cp.posting_number
             AND me.carriage_id = ? AND me.removed_at IS NULL
         )`
    )
    // 注意参数顺序:SQL 中 IN(...) 位于 NOT EXISTS 之前,因此 numbers 先于 me.carriage_id
    .all(String(storeId), Number(carriageId), ...numbers, Number(carriageId));
  if (!rows.length) return { postings: list, crossCarriagePostings: [] };
  const excluded = new Map(rows.map((r) => [r.postingNumber, r.carriageId]));
  return {
    postings: list.filter((p) => !excluded.has(String(p?.posting_number))),
    crossCarriagePostings: rows.map((r) => ({ postingNumber: r.postingNumber, carriageId: Number(r.carriageId) })),
  };
}

// 2026-11-09:本地补发候选 buildReshipCandidatesFromLocal 已废弃。
// 2026-11-10:available-postings 候选放宽为该配送方式下全部 awaiting_deliver 货件,
// 曾在本店其他发运单记录过仅作标记(见 available-postings 路由注释)。

// 为货件列表附加"已在其他发运单"标记(2026-11-09):
// 货件在本店其他发运单仍有活跃 ozon 行时,附加 inOtherCarriage=true 与 otherCarriageId,
// 供前端在详情列表/待发运弹窗中直接标记"已发货·在其他发运单",无需弹窗确认。
function attachInOtherCarriageMarks(postings, { storeId, excludeCarriageId } = {}) {
  if (!Array.isArray(postings) || !postings.length) return postings;
  const numbers = [...new Set(postings.map((p) => String(p?.posting_number || '').trim()).filter(Boolean))];
  if (!numbers.length) return postings;
  const ph = numbers.map(() => '?').join(',');
  const args = [String(storeId), ...numbers];
  let sql =
    `SELECT posting_number AS postingNumber, carriage_id AS carriageId
     FROM op_carriage_posting
     WHERE store_id = ? AND source = 'ozon' AND removed_at IS NULL
       AND posting_number IN (${ph})`;
  if (excludeCarriageId != null) {
    sql += ` AND carriage_id != ?`;
    args.push(Number(excludeCarriageId));
  }
  const rows = db.prepare(sql).all(...args);
  const byNumber = new Map();
  for (const r of rows) {
    if (!byNumber.has(r.postingNumber)) byNumber.set(r.postingNumber, Number(r.carriageId));
  }
  for (const p of postings) {
    const otherCarriageId = byNumber.get(String(p?.posting_number));
    if (otherCarriageId) {
      p.inOtherCarriage = true;
      p.otherCarriageId = otherCarriageId;
    }
  }
  return postings;
}


// 本地活跃"发运-货件"关联计数(跨店全量;2026-11-06)
// Ozon 实时接口对每个店铺只返回本店视角的货件列表/数量,跨店加入的货件看不到;
// op_carriage_posting 是跨店聚合视图(添加货件/刷新关联/历史同步共同维护),按此补全展示口径。
// 返回 Map<carriage_id(数字), 活跃货件数>
function getLocalActivePostingCounts() {
  const rows = db
    .prepare(
      `SELECT carriage_id, COUNT(*) AS n
       FROM op_carriage_posting WHERE removed_at IS NULL GROUP BY carriage_id`
    )
    .all();
  return new Map(rows.map((r) => [Number(r.carriage_id), Number(r.n)]));
}

// 为发运单列表附加"本大包实际货件 / 补登记货件"统计(2026-11-08)
// 补登记货件 = 本发运单活跃货件中,在其它发运单存在 source='manual' 补记
//   (且该发运单状态为 received/delivered/closed/formed)的货件数;
// 本大包实际货件 = 活跃货件总数 - 补登记货件。
function getCarriageSupplementCounts(carriageIds) {
  const ids = [...new Set(carriageIds.map(Number).filter((x) => Number.isFinite(x) && x > 0))];
  if (!ids.length) return new Map();
  const slots = ids.map(() => '?').join(',');
  // 2026-11-13:增加 reship(可能需要补发)统计 = 本单货件中也在本店其他发运单有活跃 ozon 行的货件数
  // (与候选列表 inOtherCarriage 口径一致:货件同时记录在多个发运单,勾选加入当前单即补发)。
  const rows = db.prepare(
    `SELECT cp.carriage_id AS carriageId,
            COUNT(*) AS total,
            SUM(CASE WHEN EXISTS (
              SELECT 1 FROM op_carriage_posting m
              JOIN op_carriage_history ch ON ch.carriage_id = m.carriage_id
              WHERE m.source = 'manual' AND m.removed_at IS NULL
                AND ch.status IN ('received','delivered','closed','formed')
                AND m.store_id = cp.store_id
                AND m.posting_number = cp.posting_number
                AND m.carriage_id != cp.carriage_id
            ) THEN 1 ELSE 0 END) AS supplement,
            SUM(CASE WHEN EXISTS (
              SELECT 1 FROM op_carriage_posting o
              WHERE o.store_id = cp.store_id
                AND o.posting_number = cp.posting_number
                AND o.carriage_id != cp.carriage_id
                AND o.source = 'ozon'
                AND o.removed_at IS NULL
            ) THEN 1 ELSE 0 END) AS reship
     FROM op_carriage_posting cp
     WHERE cp.carriage_id IN (${slots}) AND cp.removed_at IS NULL
     GROUP BY cp.carriage_id`
  ).all(...ids);
  return new Map(rows.map((r) => [Number(r.carriageId), {
    total: Number(r.total),
    supplement: Number(r.supplement),
    reship: Number(r.reship),
  }]));
}

// 2026-11-13:占位行(可创建发运)货件统计:实际本包 / 补登记 / 可能需要补发
// 候选货件 = 该配送方式下全部 awaiting_deliver 货件(与创建发运弹窗同源);
// 补登记 = 已随跨店大包发出(cross_store_shipped);可能需要补发 = 在本店其他发运单活跃(inOtherCarriage);
// 实际本包 = 候选总数 - 补登记 - 可能需要补发。
async function getPlaceholderCarriageStats(store, methods) {
  const dmIds = [];
  for (const m of methods || []) {
    for (const c of m?.carriages || []) {
      if (!Number(c?.id) || Number(c.id) <= 0) {
        const dmId = String(c.delivery_method_id ?? m.delivery_method_id);
        if (dmId && !dmIds.includes(dmId)) dmIds.push(dmId);
      }
    }
  }
  const map = new Map();
  for (const dmId of dmIds) {
    try {
      // 2026-11-13:完全本地化计算占位行统计(不依赖 Ozon 未妥投慢接口,口径与期限统计一致):
      // 候选货件 = 本店该配送方式下 status=awaiting_deliver 的本地订单。
      const rows = db
        .prepare(
          `SELECT o.posting_number
           FROM op_ozon_order o
           WHERE o.store_id = ? AND o.status = 'awaiting_deliver'
             AND o.raw_json IS NOT NULL
             AND CAST(json_extract(o.raw_json, '$.delivery_method.id') AS TEXT) = ?`
        )
        .all(String(store.id), String(dmId));
      const postings = rows.map((r) => ({ posting_number: r.posting_number }));
      if (!postings.length) {
        map.set(dmId, { total: 0, actual: 0, supplement: 0, reship: 0 });
        continue;
      }
      attachCrossStoreShippedForPostings(postings, { currentStoreId: store.id });
      attachInOtherCarriageMarks(postings, { storeId: store.id });
      const supplement = postings.filter((p) => p.cross_store_shipped).length;
      const reship = postings.filter((p) => p.inOtherCarriage).length;
      const actual = postings.filter((p) => !p.cross_store_shipped && !p.inOtherCarriage).length;
      map.set(dmId, { total: postings.length, actual, supplement, reship });
    } catch (e) {
      logger.warn({ err: e?.message }, '[order-process] 占位行货件统计计算失败(忽略)');
    }
  }
  return map;
}

// 为发运清单附加"24h内发运期限 / 已超时"货件数(2026-11-02)
// 数据源:本地 op_ozon_order.shipment_date(Ozon cutoff,与订单列表倒计时同源)。
//   - 占位行(可创建发运):该配送方式下 status=awaiting_deliver 的货件
//   - 真实发运:拉取 Ozon /v1/assembly/carriage/posting/list 货件号后按号反查
// 口径(仅统计尚未妥投的货件,已交物流/已签收/已取消/已退货不参与):
//   deadline_24h_count     = shipment_date ∈ (now, now+24h]
//   deadline_overdue_count = shipment_date <= now
// 计算失败的发运两个字段置 null,前端不展示;绝不让附加计数拖垮发运清单。
async function attachCarriageDeadlineCounts(store, methods) {
  const now = new Date();
  const nowIso = now.toISOString();
  const cutoffIso = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();
  const placeholders = [];
  const realCarriages = [];
  for (const m of methods || []) {
    for (const c of m?.carriages || []) {
      if (Number(c?.id) > 0) realCarriages.push(c);
      else placeholders.push({ method: m, carriage: c });
    }
  }

  // ① 占位行:按配送方式聚合本地 awaiting_deliver 货件
  if (placeholders.length) {
    const rows = db
      .prepare(
        `SELECT json_extract(o.raw_json, '$.delivery_method.id') AS dm_id,
                SUM(CASE WHEN o.shipment_date > ? THEN 1 ELSE 0 END) AS within24,
                SUM(CASE WHEN o.shipment_date <= ? THEN 1 ELSE 0 END) AS overdue
         FROM op_ozon_order o
         WHERE o.store_id = ?
           AND o.status = 'awaiting_deliver'
           AND o.raw_json IS NOT NULL
           AND o.shipment_date IS NOT NULL
           AND o.shipment_date <= ?
         GROUP BY dm_id`
      )
      .all(nowIso, nowIso, store.id, cutoffIso);
    const byDm = new Map(rows.map((r) => [String(r.dm_id), r]));
    for (const { method, carriage } of placeholders) {
      const r = byDm.get(String(method?.delivery_method_id));
      carriage.deadline_24h_count = Number(r?.within24) || 0;
      carriage.deadline_overdue_count = Number(r?.overdue) || 0;
    }
  }

  // ② 真实发运:优先用本地"发运-货件"关联(跨店全量)反查 shipment_date;
  //    本地无关联行的发运(未打开过详情/未同步)回退实时拉取(仅本店视角,2026-11-02 原逻辑)
  await Promise.all(
    realCarriages.map(async (carriage) => {
      carriage.deadline_24h_count = 0;
      carriage.deadline_overdue_count = 0;
      try {
        const links = db
          .prepare(
            `SELECT DISTINCT cp.store_id || '|' || cp.posting_number AS k
             FROM op_carriage_posting cp
             WHERE cp.carriage_id = ? AND cp.removed_at IS NULL`
          )
          .all(Number(carriage.id));
        if (links.length) {
          const keys = [...new Set(links.map((l) => l.k))];
          const slots = keys.map(() => '?').join(',');
          const rows = db
            .prepare(
              `SELECT SUM(CASE WHEN o.shipment_date > ? THEN 1 ELSE 0 END) AS within24,
                      SUM(CASE WHEN o.shipment_date <= ? THEN 1 ELSE 0 END) AS overdue
               FROM op_ozon_order o
               WHERE (o.store_id || '|' || o.posting_number) IN (${slots})
                 AND o.shipment_date IS NOT NULL
                 AND o.shipment_date <= ?
                 AND o.status NOT IN ('delivering', 'delivered', 'cancelled', 'returned')`
            )
            .all(nowIso, nowIso, ...keys, cutoffIso);
          carriage.deadline_24h_count = Number(rows[0]?.within24) || 0;
          carriage.deadline_overdue_count = Number(rows[0]?.overdue) || 0;
          return;
        }
        // 2026-11-13 优化:本地无关联时优先读缓存,未命中不阻塞发运清单
        // (Ozon 货件列表接口慢),后台预热后下次加载即有期限统计。
        const cachedNumbers = getCachedCarriagePostings(store.id, carriage.id);
        const numbers = cachedNumbers || [];
        if (!numbers.length) {
          void getOrFetchCarriagePostings(store, carriage.id, () =>
            fetchCarriagePostingNumbers(store, carriage.id)
          ).catch(() => {});
          return;
        }
        const slots = numbers.map(() => '?').join(',');
        const rows = db
          .prepare(
            `SELECT o.posting_number,
                    SUM(CASE WHEN o.shipment_date > ? THEN 1 ELSE 0 END) AS within24,
                    SUM(CASE WHEN o.shipment_date <= ? THEN 1 ELSE 0 END) AS overdue
             FROM op_ozon_order o
             WHERE o.store_id = ?
               AND o.posting_number IN (${slots})
               AND o.shipment_date IS NOT NULL
               AND o.shipment_date <= ?
               AND o.status NOT IN ('delivering', 'delivered', 'cancelled', 'returned')
             GROUP BY o.posting_number`
          )
          .all(nowIso, nowIso, store.id, ...numbers, cutoffIso);
        for (const r of rows) {
          carriage.deadline_24h_count += Number(r?.within24) || 0;
          carriage.deadline_overdue_count += Number(r?.overdue) || 0;
        }
      } catch (e) {
        logger.warn({ err: e?.message, carriageId: carriage.id }, '[order-process] 计算发运24h期限货件数失败');
        carriage.deadline_24h_count = null;
        carriage.deadline_overdue_count = null;
      }
    })
  );
}


// 按货件号批量补充发运期限 shipment_date(2026-11-02,货件列表弹窗用)
// Ozon 货运接口 /v1/assembly/carriage/posting/list 不返回 cutoff,
// 从本地 op_ozon_order 反查后挂到 postings[].shipment_date / postings[].ozon_status,
// 前端据此展示"24h内 / 已超时"高亮(已妥投货件不显示期限徽标)。
function attachPostingShipmentDates(storeId, postings) {
  if (!Array.isArray(postings) || !postings.length) return postings;
  const numbers = [...new Set(postings.map((p) => p?.posting_number).filter(Boolean))];
  if (!numbers.length) return postings;
  const slots = numbers.map(() => '?').join(',');
  // 2026-11-02:附带本地 operate_status(货件状态),供详情/创建发运弹窗展示
  const rows = db
    .prepare(
      `SELECT o.posting_number,
              o.shipment_date,
              o.status        AS ozon_status,
              pk.operate_status AS operate_status
       FROM op_ozon_order o
       LEFT JOIN op_package pk ON pk.ozon_order_id = o.id
       WHERE o.store_id = ? AND o.posting_number IN (${slots})`
    )
    .all(storeId, ...numbers);
  const byNumber = new Map(rows.map((r) => [r.posting_number, r]));
  for (const p of postings) {
    const r = byNumber.get(p?.posting_number);
    if (!r) continue; // 2026-11-03:本地查不到时保留原值(历史快照回填场景不应清空既有状态)
    p.shipment_date = r.shipment_date || null;
    p.ozon_status = r.ozon_status || null;
    p.operate_status = r.operate_status || null;
  }
  return postings;
}

// ── 跨店大包混装:本地货件富化与手动关联行构造(2026-11-02) ─────────
// 以下三个 helper 服务于:
//   - POST carriage/mixed-candidates(跨店待发运候选)
//   - POST carriage/posting-list(合并 manual 行到发运单详情)
// 数据源均为本地库,不调 Ozon API。

// 按 ozon_order_id 批量补充商品行 + 主图(本地 op_ozon_order_item + product_data_cache)
function attachLocalPostingProducts(postings) {
  if (!Array.isArray(postings) || !postings.length) return postings;
  const orderIds = [...new Set(postings.map((p) => Number(p.ozon_order_id)).filter(Number.isInteger))];
  if (!orderIds.length) return postings;
  const slots = orderIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT oi.ozon_order_id AS ozonOrderId, oi.sku, oi.offer_id, oi.title, oi.quantity,
              COALESCE(json_extract(pc.data, '$.primary_image[0]'), json_extract(pc.data, '$.images[0]')) AS pic_url
       FROM op_ozon_order_item oi
       LEFT JOIN product_data_cache pc ON pc.sku = CAST(oi.sku AS TEXT)
       WHERE oi.ozon_order_id IN (${slots})`
    )
    .all(...orderIds);
  const byOrder = new Map();
  for (const r of rows) {
    if (!byOrder.has(r.ozonOrderId)) byOrder.set(r.ozonOrderId, []);
    byOrder.get(r.ozonOrderId).push({
      sku: r.sku,
      offer_id: r.offer_id,
      name: r.title,
      quantity: r.quantity,
      image_url: imageCacheUrlFor(r.pic_url),
    });
  }
  for (const p of postings) {
    p.products = byOrder.get(Number(p.ozon_order_id)) || [];
  }
  return postings;
}

// 本地富化:商品行/图片 + 订单/包裹信息(跨店候选与 manual 合并共用)
// 入参:postings 每项须含 ozon_order_id 与 package_id(可含 store_id/posting_number)
function hydrateLocalPostings(postings) {
  if (!Array.isArray(postings) || !postings.length) return postings;
  const orderIds = [...new Set(postings.map((p) => Number(p.ozon_order_id)).filter(Number.isInteger))];
  const pkgIds = [...new Set(postings.map((p) => Number(p.package_id)).filter(Number.isInteger))];
  const orders = new Map();
  const packages = new Map();
  if (orderIds.length) {
    const slots = orderIds.map(() => '?').join(',');
    for (const r of db
      .prepare(
        `SELECT id, posting_number, shipment_date, in_process_at, delivery_method_name,
                warehouse_name, buyer_city, status
         FROM op_ozon_order WHERE id IN (${slots})`
      )
      .all(...orderIds)) {
      orders.set(Number(r.id), r);
    }
  }
  if (pkgIds.length) {
    const slots = pkgIds.map(() => '?').join(',');
    for (const r of db
      .prepare(
        `SELECT id, waybill_printed_at, dispatched_at, weight, operate_status
         FROM op_package WHERE id IN (${slots})`
      )
      .all(...pkgIds)) {
      packages.set(Number(r.id), r);
    }
  }
  attachLocalPostingProducts(postings);
  for (const p of postings) {
    const o = orders.get(Number(p.ozon_order_id));
    if (o) {
      p.shipment_date = o.shipment_date;
      p.in_process_at = o.in_process_at;
      p.ozon_status = o.status;
      p.delivery_method_name = o.delivery_method_name;
      p.warehouse_name = o.warehouse_name;
      p.buyer_city = o.buyer_city;
    }
    const pk = packages.get(Number(p.package_id));
    if (pk) {
      p.waybill_printed_at = pk.waybill_printed_at;
      p.dispatched_at = pk.dispatched_at;
      p.operate_status = pk.operate_status;
      p.weight_g = pk.weight != null ? Math.round(Number(pk.weight) * 1000) : null;
    }
  }
  return postings;
}

// 从本地 op_carriage_posting 读取发运单的 manual 行,构造发运单详情可展示的货件对象
function buildManualPostingObjects(storeId, carriageId) {
  const rows = getCarriagePostingRows(carriageId, { sources: ['manual'] });
  if (!rows.length) return [];
  const stores = new Map((config.loadStores() || []).map((s) => [String(s.id), s]));
  const postings = rows.map((r) => ({
    posting_number: r.postingNumber,
    store_id: r.storeId,
    store_name: stores.get(String(r.storeId))?.name || '',
    source: 'manual',
    added_at: r.addedAt,
    ozon_order_id: r.ozonOrderId,
    package_id: r.packageId,
    status: r.status,
    products: [],
  }));
  hydrateLocalPostings(postings);
  return postings;
}

// ── 跨店大包已发出标注(2026-11-07) ──
// 货件"已随跨店大包发出" ⟺ op_carriage_posting 存在 source='manual' 活跃行,
// 且所属发运单(op_carriage_history.status)为 received/delivered/closed(已发出)
// 或 formed(已形成,用户已补记视为"已随大包创建发运",2026-11-08)。
// 用途:
//   - 发运单货件列表:ozon 行标注 cross_store_shipped(已随其它大包发出,当前发运单为 Ozon 补登记);
//     manual 行在所属发运单已完成时标注 shipped_with_this_carriage(已随本发运单发出)。
//   - 待发运/跨店候选列表:标注 cross_store_shipped,供用户识别后加入新发运单做 Ozon 闭环。
function attachCrossStoreShippedForPostings(postings, { currentStoreId, currentCarriageStatus, excludeCarriageId } = {}) {
  if (!Array.isArray(postings) || !postings.length) return postings;
  const keys = [...new Set(
    postings
      .map((p) => (p?.posting_number ? `${p.store_id || currentStoreId}|${p.posting_number}` : null))
      .filter(Boolean)
  )];
  if (keys.length) {
    const slots = keys.map(() => '?').join(',');
    const whereParts = [
      "cp.source = 'manual'",
      'cp.removed_at IS NULL',
      // 2026-11-08:formed(已形成)也纳入——用户已补记的货件视为"已随大包创建发运";
      // received/delivered/closed 视为"已随大包发出",前端按 carriageStatus 区分文案。
      "ch.status IN ('received', 'delivered', 'closed', 'formed')",
      `(cp.store_id || '|' || cp.posting_number) IN (${slots})`,
    ];
    const whereArgs = [...keys];
    // 查看发运单自身详情时,manual 行就是本发运单的记录,不应再标记"已随其它大包发出"
    if (excludeCarriageId != null) {
      whereParts.push('cp.carriage_id != ?');
      whereArgs.push(Number(excludeCarriageId));
    }
    let rows = [];
    try {
      rows = db.prepare(
        `SELECT cp.store_id || '|' || cp.posting_number AS pkey,
                cp.carriage_id AS carriageId,
                ch.status AS carriageStatus,
                ch.tracking_number AS tracking,
                cp.added_at
         FROM op_carriage_posting cp
         -- 仅按 carriage_id 关联:发运单归属店铺(history.store_id)与跨店货件店铺(cp.store_id)不同
         JOIN op_carriage_history ch ON ch.carriage_id = cp.carriage_id
         WHERE ${whereParts.join(' AND ')}
         ORDER BY cp.added_at DESC`
      ).all(...whereArgs);
    } catch {
      rows = [];
    }
    const byKey = new Map();
    for (const r of rows) {
      if (!byKey.has(r.pkey)) {
        byKey.set(r.pkey, {
          carriageId: Number(r.carriageId),
          carriageStatus: r.carriageStatus || null,
          trackingNumber: r.tracking || null,
          addedAt: r.added_at || null,
        });
      }
    }
    for (const p of postings) {
      const key = p?.posting_number ? `${p.store_id || currentStoreId}|${p.posting_number}` : null;
      const flag = key ? byKey.get(key) : null;
      if (flag) p.cross_store_shipped = flag;
    }
  }
  if (currentCarriageStatus && ['received', 'delivered', 'closed'].includes(currentCarriageStatus)) {
    for (const p of postings) {
      if (p?.source === 'manual') p.shipped_with_this_carriage = true;
    }
  }
  return postings;
}

// 快递员联系方式配置(2026-10-30,支持多条 + 默认项;2026-10-30 改为全店铺通用一份)
// 全局 key: carriage_courier_contacts, value: [{ id, phone, wechatNickname, comment, isDefault }]
// 兼容迁移:历史按店铺存的数组 key(carriage_courier_contacts:<storeId>)
//          或旧单条 key(carriage_courier_contact_default:<storeId>)自动提升为全局。
const COURIER_CONTACTS_KEY = 'carriage_courier_contacts';
const STORE_CONTACTS_KEY_PREFIX = 'carriage_courier_contacts:';
const LEGACY_DEFAULT_CONTACT_KEY_PREFIX = 'carriage_courier_contact_default:';
function normalizeContactConfig(c) {
  return {
    id: String(c?.id || ''),
    phone: String(c?.phone || '').trim(),
    wechatNickname: String(c?.wechatNickname || '').trim(),
    comment: String(c?.comment || '').trim(),
    isDefault: !!c?.isDefault,
  };
}
function writeCourierContactConfigs(contacts) {
  const list = (Array.isArray(contacts) ? contacts : []).map(normalizeContactConfig);
  // 至多一条默认:重复默认只保留第一个;全未标记时第一条作为默认
  let defaultAssigned = false;
  const normalized = list.map((c) => {
    if (c.isDefault) {
      if (defaultAssigned) return { ...c, isDefault: false };
      defaultAssigned = true;
      return c;
    }
    return c;
  });
  if (!defaultAssigned && normalized.length) normalized[0].isDefault = true;
  db.prepare(
    `INSERT INTO app_config (key, value, scope, description, updated_at)
     VALUES (?, ?, 'carriage', '快递员联系方式配置(全店铺通用)', datetime('now'))
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       scope = excluded.scope,
       description = excluded.description,
       updated_at = datetime('now')`
  ).run(COURIER_CONTACTS_KEY, JSON.stringify(normalized));
  return normalized;
}
function readCourierContactConfigs() {
  // 1) 全局配置
  try {
    const row = db.prepare('SELECT value FROM app_config WHERE key = ?').get(COURIER_CONTACTS_KEY);
    if (row) {
      const arr = JSON.parse(row.value);
      if (Array.isArray(arr)) return arr.map(normalizeContactConfig);
    }
  } catch { /* 数据损坏按空处理 */ }
  // 2) 兼容迁移:历史任一店铺级配置提升为全局(取最新一条)
  try {
    const row = db
      .prepare(
        `SELECT key, value FROM app_config
         WHERE key LIKE ? OR key LIKE ?
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(`${STORE_CONTACTS_KEY_PREFIX}%`, `${LEGACY_DEFAULT_CONTACT_KEY_PREFIX}%`);
    if (row) {
      let arr = null;
      if (row.key.startsWith(STORE_CONTACTS_KEY_PREFIX)) {
        const v = JSON.parse(row.value);
        if (Array.isArray(v)) arr = v.map(normalizeContactConfig);
      } else {
        const v = JSON.parse(row.value);
        if (v && (v.phone || v.wechatNickname || v.comment)) {
          arr = [{ id: 'legacy', phone: String(v.phone || '').trim(), wechatNickname: String(v.wechatNickname || '').trim(), comment: String(v.comment || '').trim(), isDefault: true }];
        }
      }
      if (Array.isArray(arr) && arr.length) {
        return writeCourierContactConfigs(arr); // 提升并落全局 key
      }
    }
  } catch { /* 迁移失败按空处理 */ }
  return [];
}

// 配送方式列表(创建发运前置:取 delivery_method_id)
router.post('/admin/api/order-process/carriage/delivery-methods', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const r = await deliveryMethodList(store, { limit: req.body?.limit, filter: req.body?.filter });
    res.json(ok(r));
  } catch (e) { carriageHandleError(e, req, res, '获取配送方式'); }
});

// 发运清单(/v2/carriage/delivery/list;旧 /v1/posting/carriage-available 已废弃 2026-03-20)
// 2026-11-01:每次拉取同时把发运快照 upsert 到本地历史表,支撑"已完成"子 tab
router.post('/admin/api/order-process/carriage/list', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const r = await carriageDeliveryList(store, {
      cursor: req.body?.cursor,
      filter: req.body?.filter,
      limit: req.body?.limit,
    });
    for (const m of r?.methods || []) {
      for (const c of m.carriages || []) {
        // 2026-11-04:列表接口的 carriage 对象不含配送方式/发运日期,在 method 层级,合并后落库
        upsertCarriageHistory(store, {
          ...c,
          delivery_method_id: c.delivery_method_id ?? m.delivery_method_id,
          delivery_method_name: c.delivery_method_name ?? m.delivery_method_name,
          departure_date: c.departure_date ?? m.departure_date,
        });
      }
    }
    // 2026-11-06:实时清单的行不带快递单号(Ozon 接口不返回),从本地历史表合并
    // (打货运标签解析/历史同步写入 op_carriage_history.tracking_number),进行中发运也能显示单号
    const trackings = db.prepare(
      `SELECT carriage_id, tracking_number FROM op_carriage_history
       WHERE store_id = ? AND tracking_number IS NOT NULL AND tracking_number != ''`
    ).all(String(store.id));
    const tMap = new Map(trackings.map((t) => [Number(t.carriage_id), t.tracking_number]));
    for (const m of r?.methods || []) {
      for (const c of m.carriages || []) {
        if (!c.tracking_number && tMap.has(Number(c.id))) c.tracking_number = tMap.get(Number(c.id));
      }
    }
    // 2026-11-06:货件数补全跨店(实时接口只含本店货件;本地关联是跨店全量,取较大值覆盖)
    const cntMap = getLocalActivePostingCounts();
    for (const m of r?.methods || []) {
      for (const c of m.carriages || []) {
        const n = cntMap.get(Number(c.id)) || 0;
        if (n > 0) c.postings_count = Math.max(n, Number(c.postings_count) || 0);
      }
    }
    // 2026-11-08:附加"本大包实际货件 / 补登记货件"统计(跨店补登记识别,列表页展示)
    // 2026-11-13:增加"可能需要补发"统计(本单货件同时在本店其他发运单活跃)
    const statMap = getCarriageSupplementCounts(
      (r?.methods || []).flatMap((m) => (m.carriages || []).map((c) => Number(c.id)))
    );
    for (const m of r?.methods || []) {
      for (const c of m.carriages || []) {
        const st = statMap.get(Number(c.id));
        c.supplement_count = st ? st.supplement : 0;
        c.actual_count = st ? st.total - st.supplement : 0;
        c.reship_count = st ? st.reship : 0;
      }
    }
    // 2026-11-13:占位行(可创建发运)同样展示实际/补登记/可能需要补发(候选货件与创建弹窗同源)
    const placeholderStats = await getPlaceholderCarriageStats(store, r?.methods || []);
    for (const m of r?.methods || []) {
      for (const c of m.carriages || []) {
        if (!Number(c.id) || Number(c.id) <= 0) {
          const dmId = String(c.delivery_method_id ?? m.delivery_method_id);
          const st = placeholderStats.get(dmId);
          if (st) {
            c.supplement_count = st.supplement;
            c.actual_count = st.actual;
            c.reship_count = st.reship;
            if (st.total > 0) c.postings_count = st.total;
          }
        }
      }
    }
    // 2026-11-02:附加"24h内发运期限/已超时"货件数(本地 shipment_date 反查)
    try {
      await attachCarriageDeadlineCounts(store, r?.methods || []);
    } catch (e) {
      logger.warn({ err: e?.message }, '[order-process] 附加发运24h期限货件数失败(忽略)');
    }
    res.json(ok(r));
  } catch (e) { carriageHandleError(e, req, res, '获取发运清单'); }
});

// 已完成发运历史(2026-11-01):Ozon 已完成发运查不到,从本地持久化表读取
// 返回已完成(received/delivered/cancelled)或已归档(archived_at 非空)记录,
// 并解析 postings_json/contact_json 快照供"已完成"详情展示。
router.post('/admin/api/order-process/carriage/history/list', async (req, res) => {
  try {
    requireCarriageStore(req); // 仅鉴权;历史为本地全量
    // 2026-11-08:支持按 carriageId 过滤单个历史发运单(安卓端补记后刷新详情用)
    const carriageId = req.body?.carriageId ? Number(req.body.carriageId) : null;
    const rows = db
      .prepare(
        `SELECT store_id, carriage_id AS id, status, delivery_method_id, delivery_method_name,
                departure_date, warehouse_name, warehouse_city, first_mile_type, integration_type,
                postings_count, containers_count, carriage_json, postings_json, contact_json,
                tracking_number, last_seen_at, archived_at, updated_at
         FROM op_carriage_history
         WHERE (status IN ('received', 'delivered', 'cancelled', 'closed') OR archived_at IS NOT NULL)
           AND (? IS NULL OR carriage_id = ?)
         ORDER BY updated_at DESC
         LIMIT 2000`
      )
      .all(carriageId, carriageId);
    const stores = config.loadStores() || [];
    const items = rows.map((r) => {
      let postings = [];
      let contact = [];
      let carriage = null;
      try { if (r.postings_json) postings = JSON.parse(r.postings_json); } catch { /* 快照缺失 */ }
      try { if (r.contact_json) contact = JSON.parse(r.contact_json); } catch { /* 快照缺失 */ }
      try { if (r.carriage_json) carriage = JSON.parse(r.carriage_json); } catch { /* 快照缺失 */ }
      // 2026-11-03:历史快照的 ozon_status 是抓取时刻值(可能仍是 awaiting_deliver),
      // 用本地实时订单/包裹状态刷新,与订单处理页一致;跨店行按各自 store_id 分组回填。
      if (Array.isArray(postings) && postings.length) {
        const byStore = new Map();
        for (const p of postings) {
          const sid = String(p?.store_id || r.store_id);
          if (!byStore.has(sid)) byStore.set(sid, []);
          byStore.get(sid).push(p);
        }
        for (const [sid, list] of byStore) attachPostingShipmentDates(sid, list);
      }
      const storeName = stores.find((s) => String(s.id) === String(r.store_id))?.name || '';
      // 从 Ozon 列表消失被归档的进行中记录,统一显示为"已归档"历史
      const archived =
        !!r.archived_at && !['received', 'delivered', 'cancelled', 'closed'].includes(r.status);
      return {
        id: r.id,
        store_id: r.store_id,
        store_name: storeName,
        status: archived ? 'archived' : r.status,
        last_status: archived ? r.status : null,
        delivery_method_id: r.delivery_method_id,
        delivery_method_name: r.delivery_method_name,
        departure_date: r.departure_date,
        warehouse_name: r.warehouse_name,
        warehouse_city: r.warehouse_city,
        first_mile_type: r.first_mile_type,
        integration_type: r.integration_type,
        tracking_number: r.tracking_number,
        postings_count: r.postings_count,
        containers_count: r.containers_count,
        archived_at: r.archived_at,
        last_seen_at: r.last_seen_at,
        updated_at: r.updated_at,
        postings,
        contact,
        carriage,
        from_history: true,
      };
    });
    // 2026-11-06:历史行货件数同样补全跨店(快照值来自实时接口,只含本店;本地关联是跨店全量)
    const cntMap = getLocalActivePostingCounts();
    for (const it of items) {
      const n = cntMap.get(Number(it.id)) || 0;
      if (n > 0) it.postings_count = Math.max(n, Number(it.postings_count) || 0);
    }
    // 2026-11-08:附加"本大包实际货件 / 补登记货件"统计(跨店补登记识别,列表页展示)
    // 2026-11-13:增加"可能需要补发"统计(本单货件同时在本店其他发运单活跃)
    const statMap = getCarriageSupplementCounts(items.map((it) => Number(it.id)));
    for (const it of items) {
      const st = statMap.get(Number(it.id));
      it.supplement_count = st ? st.supplement : 0;
      it.actual_count = st ? st.total - st.supplement : 0;
      it.reship_count = st ? st.reship : 0;
    }
    // 2026-11-08:合并本地补记关联行(已完成发运单添加漏掉订单,source='manual',纯本地记录)。
    // 批量读一次全部活跃 manual 行按发运单分组,避免逐单查询。
    const manualRows = db
      .prepare(
        `SELECT cp.carriage_id AS carriageId,
                cp.store_id AS storeId,
                cp.posting_number AS postingNumber,
                cp.ozon_order_id AS ozonOrderId,
                cp.package_id AS packageId,
                cp.added_at AS addedAt,
                cp.status AS status
         FROM op_carriage_posting cp
         WHERE cp.source = 'manual' AND cp.removed_at IS NULL`
      )
      .all();
    const manualByCarriage = new Map();
    for (const r of manualRows) {
      const cid = Number(r.carriageId);
      if (!manualByCarriage.has(cid)) manualByCarriage.set(cid, []);
      manualByCarriage.get(cid).push(r);
    }
    const storesMap = new Map((config.loadStores() || []).map((s) => [String(s.id), s]));
    for (const it of items) {
      const manual = manualByCarriage.get(Number(it.id)) || [];
      if (manual.length) {
        const existingKeys = new Set((it.postings || []).map((p) => `${p?.store_id}|${p?.posting_number}`));
        const objs = manual
          .filter((m) => !existingKeys.has(`${m.storeId}|${m.postingNumber}`))
          .map((m) => ({
            posting_number: m.postingNumber,
            store_id: m.storeId,
            store_name: storesMap.get(String(m.storeId))?.name || '',
            source: 'manual',
            added_at: m.addedAt,
            ozon_order_id: m.ozonOrderId,
            package_id: m.packageId,
            status: m.status,
            products: [],
          }));
        if (objs.length) {
          hydrateLocalPostings(objs);
          it.postings = [...(it.postings || []), ...objs];
          it.postings_count = Math.max(Number(it.postings_count) || 0, it.postings.length);
        }
      }
      // 2026-11-08:无论本发运单是否有 manual 行,都要执行跨店补登记识别:
      // 纯 Ozon 补登记发运单(如 125505607,货件被补登记到其它发运单)同样应标注
      // "已随其它大包发出(Ozon 补登记)",不能因本单无 manual 行而跳过。
      if (Array.isArray(it.postings) && it.postings.length) {
        attachCrossStoreShippedForPostings(it.postings, {
          currentStoreId: it.store_id,
          currentCarriageStatus: it.status,
          excludeCarriageId: Number(it.id),
        });
      }
    }
    res.json(ok({ items }));
  } catch (e) { carriageHandleError(e, req, res, '获取发运历史'); }
});

// 创建发运:所有"已准备发运"货件自动进入
router.post('/admin/api/order-process/carriage/create', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const r = await carriageCreate(store, {
      deliveryMethodId: req.body?.deliveryMethodId,
      departureDate: req.body?.departureDate,
      allBlrTraceable: req.body?.allBlrTraceable,
    });
    logger.info({ storeId: store.id, carriageId: r?.carriage_id }, '[order-process] 创建发运成功');
    // 2026-11-02:创建后异步刷新本地货件-发运单关联(新发运自动包含待发运货件)
    if (r?.carriage_id) {
      void refreshCarriagePostingLink(store, r.carriage_id, {
        deliveryMethodId: req.body?.deliveryMethodId,
        departureDate: req.body?.departureDate,
      });
    }
    res.json(ok(r));
  } catch (e) { carriageHandleError(e, req, res, '创建发运'); }
});

// 发运信息
router.post('/admin/api/order-process/carriage/get', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const r = await carriageGet(store, req.body?.carriageId);
    res.json(ok(r));
  } catch (e) { carriageHandleError(e, req, res, '获取发运'); }
});

// 发运中的货件列表(附带商品主图,2026-10-30:Ozon 货运接口 products 无图片,本地缓存补;
// 2026-11-02:补充本地 shipment_date 供货件列表弹窗展示 24h内/已超时)
router.post('/admin/api/order-process/carriage/posting-list', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const carriageId = req.body?.carriageId;
    const r = await carriagePostingList(store, carriageId, {
      cursor: req.body?.cursor,
      limit: req.body?.limit,
      cutoffFrom: req.body?.cutoffFrom,
      cutoffTo: req.body?.cutoffTo,
      deliveryMethodId: req.body?.deliveryMethodId,
    });
    if (r?.postings) {
      attachPostingProductImages(store.id, r.postings);
      attachPostingShipmentDates(store.id, r.postings);
    }
    // 2026-11-09:保存 Ozon 原始列表(含跨发运单货件)——归属过滤只影响"展示",
    // 本地关联刷新必须基于原始列表,否则补发行(已显式记录在当前发运单)会被
    // markAbsentPostingsRemoved 当作"不在列表中"误删,导致补发后详情仍不展示。
    const rawPostings = r?.postings || [];
    // 2026-11-09:归属过滤——已在其他发运单活跃且当前无记录的货件,默认保持旧单归属,
    // 从本发运单展示中排除;信息随响应返回,前端可提示补发。
    // 已补发(当前发运单存在活跃行)的货件不再被排除,会正常出现在详情列表。
    if (r?.postings) {
      const resolved = resolvePostingsForCarriage(store.id, carriageId, r.postings);
      r.postings = resolved.postings;
      if (resolved.crossCarriagePostings.length) {
        r.crossCarriagePostings = resolved.crossCarriagePostings;
      }
      // 2026-11-09:补发后货件在详情列表展示时,行内标记"已发货·在其他发运单"
      attachInOtherCarriageMarks(r.postings, { storeId: store.id, excludeCarriageId: Number(carriageId) });
    }
    // 2026-11-02:读路径顺带刷新本地"货件↔发运单"关联(仅 Ozon 本店行)
    // 2026-11-09:本地关联刷新是次要操作,失败只记日志,不阻塞货件列表返回
    if (r?.postings) {
      try {
        syncCarriagePostings(store.id, carriageId, rawPostings, {
          deliveryMethodId: req.body?.deliveryMethodId,
          departureDate: req.body?.departureDate,
        });
      } catch (e) {
        logger.warn({ err: e?.message, storeId: store.id, carriageId }, '[order-process] 刷新货件-发运单关联失败(读路径)');
      }
    }
    // 2026-11-02:合并跨店手动关联行(大包混装);历史快照须包含跨店货件,
    // 因此 postings_json 在合并完成后统一写入。
    const manualPostings = buildManualPostingObjects(store.id, carriageId);
    if (manualPostings.length) {
      r.postings = [...(r.postings || []), ...manualPostings];
      r.manual_count = manualPostings.length;
    }
    // 2026-11-07:标注"已随跨店大包发出"(ozon 行补登记识别 / manual 行已随本发运单发出)
    if (r?.postings?.length) {
      const carriageStatusRow = db
        .prepare('SELECT status FROM op_carriage_history WHERE store_id = ? AND carriage_id = ?')
        .get(store.id, Number(carriageId));
      for (const p of r.postings) {
        if (!p.store_id) p.store_id = store.id;
      }
      attachCrossStoreShippedForPostings(r.postings, {
        currentStoreId: store.id,
        currentCarriageStatus: carriageStatusRow?.status || null,
        excludeCarriageId: Number(carriageId),
      });
    }
    // 2026-11-01:货件快照写回本地历史(发运完成后 Ozon 查不到)
    if (r?.postings) {
      updateCarriageHistoryJson(store.id, carriageId, {
        postingsJson: JSON.stringify(r.postings),
      });
    }
    // 2026-11-10:后台预热本配送方式未妥投池,用户打开"添加货件"弹窗时可命中缓存
    // (Ozon /v4/posting/fbs/unfulfilled/list 响应 8~20s,提前拉取避免首次等待)
    warmUnfulfilledCache(store, req.body?.deliveryMethodId, () =>
      fetchUnfulfilledAwaitingDeliver(store, req.body?.deliveryMethodId)
    );
    res.json(ok(r));
  } catch (e) { carriageHandleError(e, req, res, '获取发运货件'); }
});

// 补发货件(2026-11-09):将已在其他发运单活跃的货件显式记录到当前发运单(补发场景)。
// 前提:货件在本店其他发运单有活跃 ozon 关联(由归属过滤识别);幂等,不重复计数。
// 2026-11-09:补发必须真正写入 Ozon 发运单——先取当前发运单完整货件列表,
// 目标货件不在其中时追加后调 set-postings 全量覆盖(Ozon 实测支持一货件同时在多个发运单)。
// 仅写本地表会导致 Ozon 后台与详情列表(基于 Ozon 列表)均不出现该货件。
router.post('/admin/api/order-process/carriage/posting/reship', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const carriageId = Number(req.body?.carriageId);
    const postingNumber = String(req.body?.postingNumber || '').trim();
    if (!Number.isInteger(carriageId) || carriageId <= 0 || !postingNumber) {
      return res.status(400).json({ ok: false, message: 'carriageId 与 postingNumber 必填' });
    }
    // 2026-11-10:候选已放宽为全部 awaiting_deliver 货件(available-postings 不再要求历史存在过),
    // 因此补发校验同步去掉"曾在本店其他发运单记录过"的限制(否则 43682572-0077-1 这类
    // 只在本发运单出现过、被 Ozon 释放回池的货件无法补回)。历史仅用于返回标记 fromCarriageId。
    const fromRow = db
      .prepare(
        `SELECT carriage_id AS carriageId FROM op_carriage_posting
         WHERE store_id = ? AND posting_number = ? AND source = 'ozon'
           AND carriage_id != ?
         ORDER BY (removed_at IS NULL) DESC, added_at DESC
         LIMIT 1`
      )
      .get(store.id, postingNumber, carriageId);
    const fromCarriageId = fromRow ? Number(fromRow.carriageId) : null;
    const currentNumbers = await getOrFetchCarriagePostings(store, carriageId, () =>
      fetchCarriagePostingNumbers(store, carriageId)
    );
    const alreadyIn = currentNumbers.some((n) => String(n) === String(postingNumber));
    if (!alreadyIn) {
      const setRes = await carriageSetPostings(store, carriageId, [...currentNumbers, String(postingNumber)]);
      const item = (setRes?.result || []).find((x) => String(x?.posting_number) === String(postingNumber));
      if (item && item.result === false) {
        throw new Error(`Ozon 拒绝将货件加入发运单:${item.error || '未知错误'}`);
      }
    }
    upsertCarriagePostingRow({
      storeId: store.id,
      carriageId,
      posting: { posting_number: postingNumber },
      source: 'ozon',
      forceReship: true,
    });
    logger.info(
      { storeId: store.id, carriageId, postingNumber, fromCarriageId, ozonAdded: !alreadyIn },
      '[order-process] 补发货件到当前发运单'
    );
    // 补发改变了当前发运单货件组成(ozonAdded)与本地关联,失效候选缓存,下次打开弹窗重新拉取
    invalidateCarriageCandidateCaches(store.id, carriageId);
    res.json(ok({ carriageId, postingNumber, fromCarriageId, ozonAdded: !alreadyIn }));
  } catch (e) { carriageHandleError(e, req, res, '补发货件'); }
});

// 待发运货件列表(2026-11-02,货件列表弹窗·可创建占位行用)
// 占位行(id=0)还没有真实发运,货件列表 = 该配送方式下所有 status=awaiting_deliver 的货件
// (即点击"创建发运"后自动进入发运的那批货件)。数据源与创建发运一致:
// /v4/posting/fbs/unfulfilled/list + deliveryMethodId 过滤;附商品主图与 shipment_date。
router.post('/admin/api/order-process/carriage/pending-postings', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const deliveryMethodId = req.body?.deliveryMethodId;
    if (deliveryMethodId == null || deliveryMethodId === '') {
      throw new ApiError(ErrorCode.VALIDATION_ERROR, 'deliveryMethodId 必填');
    }
    const postings = await getOrFetchUnfulfilled(store, deliveryMethodId, () =>
      fetchUnfulfilledAwaitingDeliver(store, deliveryMethodId)
    );
    if (postings.length) {
      attachPostingProductImages(store.id, postings);
      attachPostingShipmentDates(store.id, postings);
    }
    // 2026-11-07:标注"已随跨店大包发出"(Ozon 补登记识别,不排除)
    attachCrossStoreShippedForPostings(postings, { currentStoreId: store.id });
    // 2026-11-09:标记已在其他发运单活跃的货件(创建发运弹窗行内标记,不弹窗)
    attachInOtherCarriageMarks(postings, { storeId: store.id });
    const existingCarriagePostings = findPostingsInOtherCarriages(store.id, postings);
    res.json(ok({ postings, count: postings.length, existingCarriagePostings }));
  } catch (e) { carriageHandleError(e, req, res, '获取待发运货件'); }
});

// 确认发运
router.post('/admin/api/order-process/carriage/approve', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const carriageId = req.body?.carriageId;
    const r = await carriageApprove(store, carriageId, req.body?.containersCount);
    logger.info({ storeId: store.id, carriageId }, '[order-process] 确认发运成功');
    // 新流程(2026-11):确认发运成功 → 发运单内货件 待发运 → 交运中
    try {
      const pl = await carriagePostingList(store, carriageId, { limit: 100 });
      // 2026-11-02:复用同一份货件列表刷新本地关联(写路径强一致)
      if (pl?.postings) {
        syncCarriagePostings(store.id, carriageId, pl.postings, {
          deliveryMethodId: req.body?.deliveryMethodId,
          departureDate: req.body?.departureDate,
        });
      }
      const postingNumbers = (pl?.postings || []).map((p) => p.posting_number).filter(Boolean);
      // 2026-11-02:跨店手动关联货件(大包混装)一并推进 待发运 → 交运中
      const manualRows = getCarriagePostingRows(carriageId, { sources: ['manual'] });
      const allPostingNumbers = [
        ...postingNumbers,
        ...manualRows.map((r) => r.postingNumber).filter(Boolean),
      ];
      if (allPostingNumbers.length) {
        const now = new Date().toISOString();
        db.prepare(
          `UPDATE op_package
              SET operate_status = CASE WHEN operate_status = 'wait_dispatch' THEN 'dispatching' ELSE operate_status END,
                  dispatched_at = CASE WHEN operate_status = 'wait_dispatch' THEN ? ELSE dispatched_at END,
                  gmt_modified = ?
            WHERE ozon_order_id IN (
              SELECT id FROM op_ozon_order WHERE posting_number IN (${allPostingNumbers.map(() => '?').join(',')})
            )`
        ).run(now, now, ...allPostingNumbers);
      }
    } catch (e) {
      logger.warn({ err: e?.message, carriageId }, '[order-process] 确认发运后推进货件状态失败');
    }
    res.json(ok(r));
  } catch (e) { carriageHandleError(e, req, res, '确认发运'); }
});

// 覆盖发运货件组成(全量)
router.post('/admin/api/order-process/carriage/set-postings', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const r = await carriageSetPostings(store, req.body?.carriageId, req.body?.postingNumbers);
    logger.info(
      { storeId: store.id, carriageId: req.body?.carriageId, count: (req.body?.postingNumbers || []).length },
      '[order-process] 设置发运货件成功'
    );
    // 2026-11-02:全量覆盖后异步刷新本地货件-发运单关联
    if (req.body?.carriageId) {
      void refreshCarriagePostingLink(store, req.body.carriageId);
      // 2026-11-10:加入货件改变了当前发运单组成,失效候选缓存,下次打开弹窗重新拉取
      invalidateCarriageCandidateCaches(store.id, Number(req.body.carriageId));
    }
    res.json(ok(r));
  } catch (e) { carriageHandleError(e, req, res, '设置发运货件'); }
});

// ── 添加货件候选 · Ozon 拉取辅助(2026-11-10 缓存化) ──────────
// Ozon /v4/posting/fbs/unfulfilled/list 响应实测 8~20 秒,每次打开弹窗都拉太慢。
// 拉取结果交给 carriage-candidate-cache 缓存(2 分钟),本地富化仍实时执行。
// 这两个函数被 available-postings / pending-postings / 详情页预热共用。

async function fetchUnfulfilledAwaitingDeliver(store, deliveryMethodId) {
  const postings = [];
  let cursor = '';
  let guard = 0;
  do {
    const page = await postingFbsUnfulfilledList(store, {
      cutoffFrom: '2000-01-01T00:00:00.000Z',
      cutoffTo: '2999-12-31T23:59:59.999Z',
      cursor,
      limit: 100,
      deliveryMethodId,
      withData: {},
    });
    const list = page?.result?.postings || page?.postings || [];
    for (const p of list) {
      if (p?.status === 'awaiting_deliver') postings.push(p);
    }
    cursor = page?.result?.cursor || page?.cursor || '';
    guard += 1;
    if (guard > 50) break; // 防死循环(最多 5000 条)
  } while (cursor);
  return postings;
}

async function fetchCarriagePostingNumbers(store, carriageId) {
  const numbers = [];
  let cursor = '';
  let guard = 0;
  do {
    const page = await carriagePostingList(store, Number(carriageId), { cursor, limit: 100 });
    numbers.push(...((page?.postings || []).map((p) => p?.posting_number).filter(Boolean)));
    cursor = page?.cursor || '';
    guard += 1;
    if (guard > 50) break; // 防死循环(最多 5000 条)
  } while (cursor);
  return numbers;
}

// 可加入发运的货件候选(2026-10-30,增加货件用)
// 2026-11-09 调整为「未妥投池单来源」:
//   候选 = Ozon 可发运货件池(postingFbsUnfulfilledList,status=awaiting_deliver + deliveryMethodId)
//          ∩ 本店其他发运单历史存在过(op_carriage_posting,含软删历史行)的货件。
// 背景:Ozon 发运单完结后,未扫描上网货件会被释放回 awaiting_deliver(可发运池),
// 只有这类货件才可能"丢失",需要在当前发运单找回补发;仍锁定在其他发运单
// (状态 X/delivering)的货件保持原归属,不需要补发。故候选不再基于当前发运单
// Ozon 列表/本地活跃行,而直接从未妥投池过滤"曾在本店其他发运单出现过的货件"。
router.post('/admin/api/order-process/carriage/available-postings', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const carriageId = req.body?.carriageId;
    if (!carriageId) throw new ApiError(ErrorCode.VALIDATION_ERROR, 'carriageId 必填');
    const deliveryMethodId = req.body?.deliveryMethodId;
    if (deliveryMethodId == null || deliveryMethodId === '') {
      throw new ApiError(ErrorCode.VALIDATION_ERROR, 'deliveryMethodId 必填');
    }
    // 1) 拉取该配送方式下所有 awaiting_deliver 货件(与创建发运弹窗同源)
    //    Ozon 接口响应慢(实测 8~20s),结果缓存 2 分钟;本地富化每次实时做
    const unfulfilled = await getOrFetchUnfulfilled(store, deliveryMethodId, () =>
      fetchUnfulfilledAwaitingDeliver(store, deliveryMethodId)
    );
    if (!unfulfilled.length) {
      return res.json(ok({ postings: [], count: 0, existingCarriagePostings: [] }));
    }
    // 2) 候选 = 该配送方式下全部 awaiting_deliver 货件(2026-11-10 起不再要求历史存在过)
    //    历史仅用于打标记:曾在本店其他发运单记录过的货件标注"曾记录·在 #xxx"
    const numbers = [...new Set(unfulfilled.map((p) => String(p?.posting_number || '').trim()).filter(Boolean))];
    const historyByNumber = new Map();
    if (numbers.length) {
      const ph = numbers.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT posting_number AS postingNumber,
                  MAX(carriage_id) AS carriageId
           FROM op_carriage_posting
           WHERE store_id = ? AND source = 'ozon' AND carriage_id != ?
             AND posting_number IN (${ph})
           GROUP BY posting_number`
        )
        .all(String(store.id), Number(carriageId), ...numbers);
      for (const r of rows) historyByNumber.set(r.postingNumber, Number(r.carriageId));
    }
    // 3) 排除已在当前发运单的货件(以 Ozon 发运单真实列表为准,2026-11-10)
    //    未妥投池可能包含刚加入本发运单但状态尚未更新的货件,本店候选只显示可加入的
    const currentNumbers = await getOrFetchCarriagePostings(store, carriageId, () =>
      fetchCarriagePostingNumbers(store, carriageId)
    );
    const inCurrentCarriage = new Set(currentNumbers.map((n) => String(n)));
    const candidates = unfulfilled.filter((p) => !inCurrentCarriage.has(String(p?.posting_number)));
    if (!candidates.length) {
      return res.json(ok({ postings: [], count: 0, existingCarriagePostings: [] }));
    }
    // 4) 本地富化 + 补发标记(候选=可加入当前发运单的待发运货件,勾选即加入)
    if (candidates.length) {
      attachPostingProductImages(store.id, candidates);
      attachPostingShipmentDates(store.id, candidates);
      attachCrossStoreShippedForPostings(candidates, { currentStoreId: store.id });
      for (const p of candidates) {
        if (historyByNumber.has(String(p?.posting_number))) {
          p.inOtherCarriage = true;
          p.otherCarriageId = historyByNumber.get(String(p?.posting_number));
        }
      }
    }
    const existingCarriagePostings = findPostingsInOtherCarriages(store.id, candidates, carriageId);
    res.json(ok({ postings: candidates, count: candidates.length, existingCarriagePostings }));
  } catch (e) { carriageHandleError(e, req, res, '获取可加入货件'); }
});

// ── 跨店大包混装(2026-11-02):本地关联其它店铺待发运货件 ──────────
// Ozon 发运 API 只认本店货件;跨店货件仅本地关联(source='manual'),不推送 Ozon。
// 候选数据源为本地库(待发运包裹),支持按打单时间 COALESCE(waybill_printed_at, dispatched_at) 筛选。

// 待发运候选(2026-11-06:sourceStoreIds 支持多选,兼容单选 sourceStoreId)
// 2026-11-08:includeSelf=true 时纳入发运单归属店铺(本店),用于"已完成发运单补记漏掉订单"。
router.post('/admin/api/order-process/carriage/mixed-candidates', async (req, res) => {
  try {
    const store = requireCarriageStore(req); // 发运单归属店铺
    const carriageId = req.body?.carriageId;
    if (!carriageId) throw new ApiError(ErrorCode.VALIDATION_ERROR, 'carriageId 必填');
    const includeSelf = !!req.body?.includeSelf;
    // 多选(Web 端)优先,单选(小程序端)兜底;includeSelf 且未指定店铺时默认 本店+全部已配置店铺
    let rawIds = Array.isArray(req.body?.sourceStoreIds) && req.body.sourceStoreIds.length
      ? req.body.sourceStoreIds.map((x) => String(x))
      : (req.body?.sourceStoreId ? [String(req.body.sourceStoreId)] : []);
    const allStores = config.loadStores() || [];
    if (!rawIds.length && includeSelf) {
      rawIds = [
        String(store.id),
        ...allStores
          .filter((s) => String(s.id) !== String(store.id) && s?.sync_credentials?.clientId)
          .map((s) => String(s.id)),
      ];
    }
    if (!rawIds.length) throw new ApiError(ErrorCode.VALIDATION_ERROR, '请至少选择一个店铺');
    // 本店仅 includeSelf 时纳入;其它店铺要求已配置 sync_credentials
    const srcStores = allStores.filter((s) => {
      if (!rawIds.includes(String(s.id))) return false;
      if (String(s.id) === String(store.id)) return includeSelf;
      return !!s?.sync_credentials?.clientId;
    });
    if (!srcStores.length) {
      throw new ApiError(ErrorCode.VALIDATION_ERROR, '所选店铺不可用(需为本店补记或已配置同步凭据的店铺)');
    }
    const printedFrom = req.body?.printedFrom || null;
    const printedTo = req.body?.printedTo || null;
    const keyword = req.body?.keyword ? String(req.body.keyword).trim() : null;
    const storePlaceholders = srcStores.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT o.id AS ozonOrderId,
                o.posting_number AS postingNumber,
                o.order_id AS orderId,
                o.shipment_date AS shipmentDate,
                o.in_process_at AS inProcessAt,
                o.delivery_method_name AS deliveryMethodName,
                o.warehouse_name AS warehouseName,
                o.buyer_city AS buyerCity,
                p.id AS packageId,
                p.store_id AS storeId,
                p.weight AS weightKg,
                p.waybill_printed_at AS waybillPrintedAt,
                p.dispatched_at AS dispatchedAt,
                COALESCE(p.waybill_printed_at, p.dispatched_at) AS printedAt
         FROM op_package p
         JOIN op_ozon_order o ON o.id = p.ozon_order_id
         WHERE p.store_id IN (${storePlaceholders})
           -- 2026-11-13:跨店候选放宽为 待发运(wait_dispatch) 或 Ozon 仍在待发运池(awaiting_deliver)
           -- 解决:货件曾在本店发运单记录导致本地状态推进为 dispatching,但 Ozon 发运单完结后未上网被释放回池,
           -- 此时应能在其他发运单中再次作为跨店货件补记/补发。
           AND (p.operate_status = 'wait_dispatch' OR o.status = 'awaiting_deliver')
           AND (? IS NULL OR COALESCE(p.waybill_printed_at, p.dispatched_at) >= ?)
           AND (? IS NULL OR COALESCE(p.waybill_printed_at, p.dispatched_at) <= ?)
           AND (? IS NULL OR o.posting_number LIKE ?)
           AND NOT EXISTS (
             SELECT 1 FROM op_carriage_posting cp
             WHERE cp.store_id = p.store_id
               AND cp.posting_number = o.posting_number
               AND cp.removed_at IS NULL
               AND (cp.source = 'manual' OR cp.carriage_id = ?)
           )
         ORDER BY COALESCE(p.waybill_printed_at, p.dispatched_at) DESC, o.posting_number
         LIMIT 500`
      )
      .all(
        ...srcStores.map((s) => String(s.id)),
        printedFrom, printedFrom,
        printedTo, printedTo,
        keyword ? `%${keyword}%` : null, keyword ? `%${keyword}%` : null,
        Number(carriageId)
      );

    const nameById = new Map(srcStores.map((s) => [String(s.id), s.name || s.id]));
    const postings = rows.map((r) => ({
      posting_number: r.postingNumber,
      store_id: r.storeId,
      store_name: nameById.get(String(r.storeId)) || '',
      ozon_order_id: r.ozonOrderId,
      package_id: r.packageId,
      order_id: r.orderId,
      shipment_date: r.shipmentDate,
      in_process_at: r.inProcessAt,
      delivery_method_name: r.deliveryMethodName,
      warehouse_name: r.warehouseName,
      buyer_city: r.buyerCity,
      waybill_printed_at: r.waybillPrintedAt,
      dispatched_at: r.dispatchedAt,
      printed_at: r.printedAt,
      status: 'awaiting_deliver',
      source: 'manual',
      products: [],
    }));
    hydrateLocalPostings(postings);
    // 2026-11-07:标注"已随跨店大包发出"(供用户识别后加入新发运单做 Ozon 补登记,不排除)
    attachCrossStoreShippedForPostings(postings, { currentStoreId: store.id });
    res.json(ok({ postings, count: postings.length }));
  } catch (e) { carriageHandleError(e, req, res, '获取跨店待发运货件'); }
});

// 添加跨店货件(本地关联,幂等)
router.post('/admin/api/order-process/carriage/mixed/add', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const carriageId = req.body?.carriageId;
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!carriageId) throw new ApiError(ErrorCode.VALIDATION_ERROR, 'carriageId 必填');
    if (!items.length) throw new ApiError(ErrorCode.VALIDATION_ERROR, 'items 必填');
    const added = [];
    const skipped = [];
    for (const it of items) {
      const r = addManualCarriagePosting({
        carriageId: Number(carriageId),
        postingStoreId: it?.storeId,
        postingNumber: it?.postingNumber,
      });
      if (r.added) {
        added.push({ storeId: it?.storeId, postingNumber: it?.postingNumber });
      } else {
        skipped.push({
          storeId: it?.storeId,
          postingNumber: it?.postingNumber,
          reason: r.reason,
          carriageId: r.carriageId ?? null,
        });
      }
    }
    if (added.length) {
      logger.info(
        { storeId: store.id, carriageId: Number(carriageId), added: added.length, skipped: skipped.length },
        '[order-process] 添加跨店货件成功'
      );
      // 2026-11-07:为已加入货件附加"已随跨店大包发出"标记(前端提示 Ozon 补登记用)
      const addedPostings = added.map((it) => ({ store_id: it.storeId, posting_number: it.postingNumber }));
      attachCrossStoreShippedForPostings(addedPostings, { currentStoreId: store.id });
      for (let i = 0; i < added.length; i++) {
        added[i].crossStoreShipped = addedPostings[i]?.cross_store_shipped || null;
      }
      // 2026-11-08:补记关联的货件同步 待发运 → 交运中(与确认发运一致,修正漏记订单状态)
      try {
        const postingNumbers = added.map((it) => it.postingNumber).filter(Boolean);
        if (postingNumbers.length) {
          const now = new Date().toISOString();
          db.prepare(
            `UPDATE op_package
                SET operate_status = CASE WHEN operate_status = 'wait_dispatch' THEN 'dispatching' ELSE operate_status END,
                    dispatched_at = CASE WHEN operate_status = 'wait_dispatch' THEN ? ELSE dispatched_at END,
                    gmt_modified = ?
              WHERE ozon_order_id IN (
                SELECT id FROM op_ozon_order WHERE posting_number IN (${postingNumbers.map(() => '?').join(',')})
              )`
          ).run(now, now, ...postingNumbers);
        }
      } catch (e) {
        logger.warn({ err: e?.message, carriageId: Number(carriageId) }, '[order-process] 补记关联后推进货件状态失败');
      }
    }
    res.json(ok({ added, skipped, addedCount: added.length, skippedCount: skipped.length }));
  } catch (e) { carriageHandleError(e, req, res, '添加跨店货件'); }
});

// 移除跨店货件(本地软删除,只动 manual 行)
router.post('/admin/api/order-process/carriage/mixed/remove', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const removed = removeManualCarriagePosting({
      carriageId: req.body?.carriageId,
      postingStoreId: req.body?.postingStoreId,
      postingNumber: req.body?.postingNumber,
    });
    if (removed) {
      logger.info(
        { storeId: store.id, carriageId: req.body?.carriageId, postingStoreId: req.body?.postingStoreId, postingNumber: req.body?.postingNumber },
        '[order-process] 移除跨店货件'
      );
    }
    res.json(ok({ removed }));
  } catch (e) { carriageHandleError(e, req, res, '移除跨店货件'); }
});

// 取消发运
router.post('/admin/api/order-process/carriage/cancel', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const r = await carriageCancel(store, req.body?.carriageId);
    logger.info({ storeId: store.id, carriageId: req.body?.carriageId, status: r?.carriage_status }, '[order-process] 取消发运成功');
    // 2026-11-02:取消后货件回到待发运池,本地活跃关联全部标记移出
    if (req.body?.carriageId) {
      const removed = markCarriageRemoved(store.id, req.body.carriageId);
      if (removed) {
        logger.info({ storeId: store.id, carriageId: req.body.carriageId, removed }, '[order-process] 取消发运清除货件关联');
      }
    }
    res.json(ok(r));
  } catch (e) { carriageHandleError(e, req, res, '取消发运'); }
});

// 设置快递员联系方式(OGL 上门取件场景)
router.post('/admin/api/order-process/carriage/courier-contact/set', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const r = await carriageCourierContactSet(store, {
      carriageId: req.body?.carriageId,
      phone: req.body?.phone,
      wechatNickname: req.body?.wechatNickname,
      comment: req.body?.comment,
    });
    logger.info({ storeId: store.id, carriageId: req.body?.carriageId }, '[order-process] 设置快递员联系方式成功');
    res.json(ok(r));
  } catch (e) { carriageHandleError(e, req, res, '设置联系方式'); }
});

// 获取快递员联系方式
router.post('/admin/api/order-process/carriage/courier-contact/get', async (req, res) => {
  try {
    const store = requireCarriageStore(req);
    const r = await carriageCourierContactGet(store, req.body?.carriageId);
    // 2026-11-01:联系方式快照写回本地历史(发运完成后 Ozon 查不到)
    if (r?.contact) {
      updateCarriageHistoryJson(store.id, req.body?.carriageId, {
        contactJson: JSON.stringify(r.contact),
      });
    }
    res.json(ok(r));
  } catch (e) { carriageHandleError(e, req, res, '获取联系方式'); }
});

// 获取默认快递员联系方式(兼容旧接口:返回全局配置列表中的默认项;配置全店铺通用)
router.post('/admin/api/order-process/carriage/courier-contact/default/get', async (req, res) => {
  try {
    requireCarriageStore(req);
    const contacts = readCourierContactConfigs();
    const def = contacts.find((c) => c.isDefault) || contacts[0] || null;
    res.json(ok({ contact: def ? { phone: def.phone, wechatNickname: def.wechatNickname, comment: def.comment } : null }));
  } catch (e) { carriageHandleError(e, req, res, '获取默认联系方式'); }
});

// 保存默认快递员联系方式(兼容旧接口:写为全局配置的默认项)
router.post('/admin/api/order-process/carriage/courier-contact/default/set', async (req, res) => {
  try {
    requireCarriageStore(req);
    const { phone, wechatNickname, comment } = req.body || {};
    const contacts = readCourierContactConfigs().map((c) => ({ ...c, isDefault: false }));
    contacts.push({
      id: String(Date.now()),
      phone: String(phone || '').trim(),
      wechatNickname: String(wechatNickname || '').trim(),
      comment: String(comment || '').trim(),
      isDefault: true,
    });
    const saved = writeCourierContactConfigs(contacts);
    const def = saved.find((c) => c.isDefault) || saved[0] || null;
    res.json(ok({ contact: def ? { phone: def.phone, wechatNickname: def.wechatNickname, comment: def.comment } : null }));
  } catch (e) { carriageHandleError(e, req, res, '保存默认联系方式'); }
});

// 获取快递员联系方式配置列表(2026-10-30,多条 + 默认项;全店铺通用)
router.post('/admin/api/order-process/carriage/courier-contact/config/list', async (req, res) => {
  try {
    requireCarriageStore(req);
    res.json(ok({ contacts: readCourierContactConfigs() }));
  } catch (e) { carriageHandleError(e, req, res, '获取联系方式配置'); }
});

// 保存快递员联系方式配置列表(全量覆盖,全店铺通用)
router.post('/admin/api/order-process/carriage/courier-contact/config/save', async (req, res) => {
  try {
    requireCarriageStore(req);
    const saved = writeCourierContactConfigs(req.body?.contacts);
    logger.info({ count: saved.length }, '[order-process] 保存快递员联系方式配置成功');
    res.json(ok({ contacts: saved }));
  } catch (e) { carriageHandleError(e, req, res, '保存联系方式配置'); }
});

router.post('/admin/api/order-process/rub-rate', (req, res, next) => {
  try {
    const rate = Number(req.body?.rate);
    if (!(rate > 0)) {
      return res.status(400).json({ ok: false, message: 'rate 必须为正数' });
    }
    const r = setRubCnyRate(rate);
    logger.info({ rate: r.rate }, '[order-process] RUB→CNY 汇率已更新');
    res.json(ok(r));
  } catch (e) {
    next(e);
  }
});

// ════════════════════════════════════════════════════════════════
// 妙手 ERP 订单数据(2026-09,独立新表)
// 数据来源:miaoshou-helper 插件从妙手历史订单页提取
// ════════════════════════════════════════════════════════════════

// ── 从妙手同步(插件提取后 POST 到此接口)──────────────────
// body: { orders: [...] }  — 来自插件 ms-orders-extract.js 的精简数据
router.post('/admin/api/order-process/sync-from-miaoshou', (req, res, next) => {
  try {
    const orders = req.body?.orders;
    if (!Array.isArray(orders) || !orders.length) {
      return res.status(400).json({ ok: false, message: 'orders 数组必填' });
    }
    const result = upsertMiaoshouOrders(orders);
    logger.info(result, '[order-process] 妙手数据入库完成');
    res.json(ok(result));
  } catch (e) {
    next(e);
  }
});

// ── 妙手订单列表(分页,关联本地 op_package,含应计合计)─────
router.get('/admin/api/order-process/miaoshou-list', (req, res, next) => {
  try {
    const data = listMiaoshouPackages({
      page: req.query.page,
      pageSize: req.query.pageSize,
      shopNick: req.query.shopNick,
      keyword: req.query.keyword,
      appPackageTab: req.query.appPackageTab,
      localLinked: req.query.localLinked,
    });
    data.rubRate = resolveRubCnyRate();
    // 金额列六行注入(对齐订单处理页):已关联本地的行带出应计 CNY 分组/利润
    // 采购金额用妙手侧采购单合计(真实采购支出),无妙手采购单时回退本地录入
    const linked = data.packages.filter((p) => p.local_pkg_id);
    if (linked.length) {
      const localIds = linked.map((p) => p.local_pkg_id);
      const accrualMap = buildAccrualBreakdown(
        linked.map((p) => ({
          id: p.local_pkg_id,
          accrualTotal: p.accrual_total != null ? Number(p.accrual_total) : null,
          accrualSaleTotal: p.accrual_sale_total != null ? Number(p.accrual_sale_total) : null,
        })),
        getAccrualTypeSumsByPackageIds(localIds),
        data.rubRate?.rate
      );
      for (const p of linked) {
        if (accrualMap.has(p.local_pkg_id)) p.accrual = accrualMap.get(p.local_pkg_id);
      }
    }
    for (const p of data.packages) {
      // 采购金额兜底链(2026-09-04 修订):
      // 1. ms_has_manual(有isAuto=0采购单,用券场景)→ 妙手包裹级(用户已手动纠正)
      // 2. ms_purchase_amount(quantity 加权分摊值) > 0 → 加权分摊(isAuto=1,多采购单场景)
      // 3. 妙手包裹级 purchase_amount(手工单 payment=0,或加权分摊为空时回退)
      // 4. 本地录入 total_purchase_amount(最终兜底)
      const hasManual = Number(p.ms_has_manual) > 0;
      const msShared = p.ms_purchase_amount != null ? Number(p.ms_purchase_amount) : null;
      const pkgAmount = p.purchase_amount != null ? Number(p.purchase_amount) : null;
      if (hasManual && pkgAmount > 0) {
        // 用券场景(isAuto=0):妙手包裹级已被用户手动纠正,可信
        p.purchase_amount = pkgAmount;
      } else if (msShared > 0) {
        // 自动同步(isAuto=1):用 quantity 加权分摊
        p.purchase_amount = msShared;
      } else if (pkgAmount > 0) {
        // 兜底:妙手包裹级(手工单或加权分摊为空)
        p.purchase_amount = pkgAmount;
      } else {
        // 最终兜底:本地录入
        p.purchase_amount = Number(p.total_purchase_amount) || 0;
      }
      // 重量来源优先级:1)妙手称重 2)系统自定义 3)Ozon后台同步(与订单处理页一致)
      const msWeight = p.weighing_weight != null ? Number(p.weighing_weight) : null;
      if (msWeight != null && msWeight > 0) {
        p.weightG = msWeight;
        p.weightSource = 'miaoshou';
      } else {
        // 妙手称重缺失,回退查 product_data_cache.custom_weight_g + product_attributes_cache
        const wMap = orderPackageDao.getWeightsByPackageIds([p.id]);
        if (wMap.has(p.id)) {
          p.weightG = wMap.get(p.id).weightG;
          p.weightSource = wMap.get(p.id).source;
        }
      }
      p.profit = computeProfit({
        orderAmount: p.order_amount,
        totalPurchaseAmount: p.purchase_amount,
        accrual: p.accrual,
        weightG: p.weightG,
        weightSource: p.weightSource,
      }, p.app_package_tab === 'closed' || p.platform_package_status === 'cancelled',
      data.rubRate?.rate);
    }
    res.json(ok(data));
  } catch (e) {
    next(e);
  }
});

// ── 妙手订单状态 tab 计数(按 operate_status 分组)─────────
router.get('/admin/api/order-process/miaoshou-tabs', (_req, res, next) => {
  try {
    res.json(ok(countMiaoshouTabs()));
  } catch (e) {
    next(e);
  }
});

// ── 妙手订单详情(含采购单列表 + 本地关联包裹应计明细)─────
router.get('/admin/api/order-process/miaoshou-detail/:id', (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const detail = getMiaoshouPackageDetail(id);
    if (!detail) return res.status(404).json({ ok: false, message: '妙手订单不存在' });
    detail.rubRate = resolveRubCnyRate();
    res.json(ok(detail));
  } catch (e) {
    next(e);
  }
});

// ── 从妙手同步到本地订单 ─────────────────────────────────────
// 把妙手订单的重量/备注/妙手口径采购金额/采购订单详情同步到本地 op_package + op_purchase_order
// 关联键:op_package.logistics_no = miaoshou_package.posting_number
// 平台映射:天猫(tmall)→ 淘宝(taobao),其它直接映射
// 请求体(可选):{ packageIds: [1,2,3] }  不传 = 同步 logistics_no 非空的全部
router.post('/admin/api/order-process/sync-ms-to-local', (req, res, next) => {
  try {
    const packageIds = Array.isArray(req.body?.packageIds)
      ? req.body.packageIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
      : [];
    const result = orderPackageDao.syncFromMiaoshou({ packageIds });
    logger.info({ ...result, errors: result.errors?.slice(0, 5) }, '[order-process] 从妙手同步到本地完成');
    res.json(ok(result));
  } catch (e) {
    next(e);
  }
});

// 补全采购订单商品信息(目前仅支持拼多多,后续可扩展到 1688/淘宝)
// body: { items: [{ purchaseSn, platform, goods: [{goodsName, spec, price, number, thumbUrl}] }] }
// 前端调用插件 searchPddOrder(orderSn) 拿到商品图+数量后批量推送
router.post('/admin/api/order-process/enrich-purchase-items', (req, res, next) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length) return res.json(ok({ updated: 0, skipped: 0 }));
    const result = orderPackageDao.enrichPurchaseItems(items);
    logger.info(result, '[order-process] 补全采购订单商品信息完成');
    // 2026-11-27:补全后单商品行单 SKU 的采购单自动积累货源(异步,不阻塞响应)
    setImmediate(() => {
      const seen = new Set();
      for (const it of items) {
        const platform = it.platform || 'yangkeduo';
        const sn = it.purchaseSn;
        if (!sn || seen.has(`${platform}|${sn}`)) continue;
        seen.add(`${platform}|${sn}`);
        try {
          supplierProductsService.accumulateByPurchaseSn(platform, sn);
        } catch { /* 忽略单条失败 */ }
      }
    });
    res.json(ok(result));
  } catch (e) {
    next(e);
  }
});

// 待补全采购订单列表(items_json 为空的所有采购单,不限当前页)
// 供前端"补全采购订单信息"按钮拉取全量待补全清单,串行+限速逐个搜索
// query: ?platform=yangkeduo(可选,按平台过滤)
router.get('/admin/api/order-process/pending-purchases', (req, res, next) => {
  try {
    const platform = req.query.platform || '';
    const list = orderPackageDao.listPendingPurchases(platform || null);
    res.json(ok(list));
  } catch (e) { next(e); }
});

// 手动同步采购物流信息(2026-09-17,前端"同步采购物流信息"按钮)
// 与每小时定时轮同逻辑互斥:补物流单号(1688)+拉完整轨迹(1688官方API+拼多多goods_express)
// POST 启动(后台异步执行,立即返回);GET 查询进度(前端3s轮询)
router.post('/admin/api/order-process/sync-purchase-logistics', (_req, res, next) => {
  try {
    const r = triggerPurchaseLogisticsSync();
    res.json(ok({ started: r.started, status: r.status }));
  } catch (e) { next(e); }
});

router.get('/admin/api/order-process/sync-purchase-logistics', (_req, res, next) => {
  try {
    res.json(ok(getPurchaseLogisticsStatus()));
  } catch (e) { next(e); }
});

// ── 单包裹同步采购物流(列表行"同步采购物流"按钮,2026-09-17)──────────
// POST body: { packageId: number }
// 范围:该包裹全部关联采购单;1688 官方API补单号+拉轨迹、拼多多搜索补单号+浏览器拉轨迹;
// 淘宝/手工单暂不支持(结果里 skip 说明)。强制刷新:不受定时轮的 1 小时窗口限制;
// 与定时轮不互斥(浏览器操作经 SerialQueue 串行,写入幂等)。
// 返回 { orders, results: [{purchaseSn, platform, action, detail}] }
router.post('/admin/api/order-process/sync-package-purchase-logistics', async (req, res, next) => {
  try {
    const id = Number(req.body?.packageId);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ ok: false, message: 'packageId 必须为正整数' });
    }
    const r = await syncPurchaseLogisticsForPackage(id);
    logger.info({ packageId: id, orders: r.orders, results: r.results }, '[order-process] 单包裹采购物流同步完成');
    res.json(ok(r));
  } catch (e) {
    const msg = e?.message || String(e);
    logger.warn({ err: msg, packageId: req.body?.packageId }, '[order-process] 单包裹采购物流同步失败');
    res.status(502).json({ ok: false, message: msg });
  }
});

// ── 货件包装照片上传(2026-11-11,安卓拍照发运)──────────
// POST body: { storeId, packageId?, postingNumber, imageBase64 }
// 照片压缩后保存到 public/uploads/pack-photos/{storeId}/{postingNumber}_{ts}.jpg,
// 记录写入 op_package_photo,订单详情页按货件展示。base64 JSON 传输(express.json 50mb 已够)。
router.post('/admin/api/order-process/photo-upload', async (req, res, next) => {
  try {
    const { storeId, packageId, postingNumber, imageBase64 } = req.body || {};
    const posting = String(postingNumber || '').trim();
    const b64 = String(imageBase64 || '').trim();
    if (!posting) return res.status(400).json({ ok: false, message: 'postingNumber 必填' });
    if (!b64) return res.status(400).json({ ok: false, message: 'imageBase64 必填' });
    // 兼容 data:image/...;base64, 前缀与裸 base64 两种形式
    const m = b64.match(/^data:image\/[\w.+-]+;base64,(.*)$/s);
    const raw = m ? m[1] : b64;
    const buf = Buffer.from(raw, 'base64');
    if (!buf.length) return res.status(400).json({ ok: false, message: '图片内容为空' });
    // sharp 压缩校验:最长边 1600px、JPEG 质量 85;非图片输入会抛错
    let out;
    try {
      out = await sharp(buf)
        .rotate()
        .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toBuffer();
    } catch {
      return res.status(400).json({ ok: false, message: '图片解码失败,请上传 JPG/PNG/WebP' });
    }
    const store = String(storeId || 'unknown').replace(/[^\w-]/g, '');
    const relDir = `uploads/pack-photos/${store}`;
    const absDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', relDir);
    mkdirSync(absDir, { recursive: true });
    const fileName = `${posting}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.jpg`;
    const relPath = `/${relDir}/${fileName}`;
    writeFileSync(join(absDir, fileName), out);
    const pid = packageId != null ? Number(packageId) : null;
    const r = db.prepare(
      `INSERT INTO op_package_photo (store_id, package_id, posting_number, photo_url, uploader)
       VALUES (?, ?, ?, ?, ?)`
    ).run(
      store || null,
      Number.isInteger(pid) && pid > 0 ? pid : null,
      posting,
      relPath,
      req.user?.phone || 'system'
    );
    logger.info({ storeId, packageId: pid, postingNumber: posting, photoUrl: relPath }, '[order-process] 货件包装照片上传成功');
    res.json(ok({ photoId: Number(r.lastInsertRowid), photoUrl: relPath }));
  } catch (e) {
    next(e);
  }
});

export default router;
