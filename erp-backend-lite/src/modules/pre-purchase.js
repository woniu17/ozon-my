// 预采购订单路由(2026-11-16)
// 预采购 = 提前采购商品、暂不绑定 Ozon 订单;到货后扫描快递单号签收。
// 与 op_purchase_order(已关联 Ozon 包裹的采购)独立。
//
// 路由:
//   GET  /admin/api/pre-purchase/list?tab=all|pending|received&keyword=&page=&pageSize=
//   POST /admin/api/pre-purchase/create          新增预采购(仅选平台订单)
//   PUT  /admin/api/pre-purchase/update/:id      修改快递单号/备注等
//   POST /admin/api/pre-purchase/receive         签收(ids 或 logisticsNo)
//   POST /admin/api/pre-purchase/receive-by-code 扫描签收用:按快递单号查 pending 预采购(不签收)
//   DELETE /admin/api/pre-purchase/delete/:id    删除
import { Router } from 'express';
import config from '../config/index.js';
import { db } from '../db/index.js';
import { ok } from '../utils/response.js';
import { ApiError, ErrorCode } from '../utils/error-codes.js';
import { imageCacheUrlFor } from '../services/order-image-cache.js';
import logger from '../middleware/log.js';
import { getTraceForOrder, getLogisticsForOrder, hasAliOpenApiToken } from '../services/platform-orders/adapters/ali1688-openapi.js';
import { getPddTrace } from '../services/platform-orders/adapters/pdd.js';
import { getTaobaoTrace } from '../services/platform-orders/adapters/taobao.js';
import { getXianyuTrace } from '../services/platform-orders/adapters/xianyu.js';

const router = Router();

const nowIso = () => new Date().toISOString();
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** 商品图片重写为本地图床(与采购单一致) */
function mapGoods(goods) {
  if (!Array.isArray(goods)) return [];
  return goods.map((g) => {
    const out = { ...g };
    for (const k of ['thumbUrl', 'picUrl', 'image_url']) {
      if (typeof out[k] === 'string' && out[k]) out[k] = imageCacheUrlFor(out[k]);
    }
    return out;
  });
}

function rowToItem(r) {
  let items = [];
  let platformGoods = [];
  try { items = JSON.parse(r.items_json) || []; } catch { items = []; }
  try { platformGoods = JSON.parse(r.platform_goods_json) || []; } catch { platformGoods = []; }
  const goods = mapGoods(items.length ? items : platformGoods);
  const totalQty = goods.reduce((s, g) => s + (Number(g.number || g.num || g.quantity) || 0), 0);
  let trace = [];
  try { trace = r.trace_json ? JSON.parse(r.trace_json) : []; } catch { trace = []; }
  return {
    id: r.id,
    platform: r.platform,
    purchaseSn: r.purchase_sn,
    buyerAccount: r.buyer_account,
    buyerUserId: r.buyer_user_id,
    sellerName: r.seller_name,
    paymentAmount: r.payment_amount != null ? Number(r.payment_amount) : 0,
    goodsAmount: r.goods_amount != null ? Number(r.goods_amount) : 0,
    logisticsCompany: r.logistics_company,
    logisticsNo: r.logistics_no,
    poStatus: r.po_status,
    payAt: r.pay_at,
    note: r.note,
    receiveStatus: r.receive_status,
    receivedAt: r.received_at,
    receivedBy: r.received_by,
    usedAt: r.used_at || null,
    linkedPackages: getLinkedPackages(r.platform, r.purchase_sn),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    items: goods,
    totalQty,
    trace,
    lastTraceAt: r.last_trace_at || null,
    lastTraceDesc: r.last_trace_desc || null,
  };
}

// ── 列表 ──
router.get('/admin/api/pre-purchase/list', (req, res, next) => {
  try {
    const tab = String(req.query.tab || 'all');
    const keyword = String(req.query.keyword || '').trim();
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 20));
    const where = [];
    const args = [];
    if (tab === 'pending' || tab === 'received' || tab === 'used') {
      where.push('receive_status = ?');
      args.push(tab);
    }
    if (keyword) {
      where.push('(purchase_sn LIKE ? OR logistics_no LIKE ? OR platform LIKE ?)');
      const kw = `%${keyword}%`;
      args.push(kw, kw, kw);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db.prepare(`SELECT COUNT(*) AS n FROM op_pre_purchase ${whereSql}`).get(...args).n;
    const rows = db
      .prepare(
        `SELECT * FROM op_pre_purchase ${whereSql}
         ORDER BY CASE receive_status WHEN 'pending' THEN 0 WHEN 'received' THEN 1 ELSE 2 END, id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...args, pageSize, (page - 1) * pageSize);
    const counts = db
      .prepare(
        `SELECT COUNT(*) AS allN,
                SUM(CASE WHEN receive_status='pending' THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN receive_status='received' THEN 1 ELSE 0 END) AS received,
                SUM(CASE WHEN receive_status='used' THEN 1 ELSE 0 END) AS used
           FROM op_pre_purchase`
      )
      .get();
    res.json(ok({
      items: rows.map(rowToItem),
      total,
      page,
      pageSize,
      counts: {
        all: Number(counts.allN) || 0,
        pending: Number(counts.pending) || 0,
        received: Number(counts.received) || 0,
        used: Number(counts.used) || 0,
      },
    }));
  } catch (e) {
    next(e);
  }
});

// 平台订单 platform(接口值) → op_purchase_order.platform(存储值)
const PURCHASE_PLATFORM = {
  pdd: 'yangkeduo', yangkeduo: 'yangkeduo',
  ali1688: '1688', '1688': '1688',
  taobao: 'taobao', xianyu: 'xianyu', other: 'other',
};

/** 预采购平台单号 → 已关联的 Ozon 包裹/货件(2026-12,列表展示用) */
let _linkedPackagesStmt = null;
function getLinkedPackages(platform, purchaseSn) {
  const plat = PURCHASE_PLATFORM[String(platform || '').toLowerCase()] || String(platform || '');
  const sn = String(purchaseSn || '').trim();
  if (!plat || !sn) return [];
  try {
    if (!_linkedPackagesStmt) {
      _linkedPackagesStmt = db.prepare(
        `SELECT DISTINCT p.id, p.package_no, p.operate_status,
                o.posting_number, o.order_number, o.status AS ozon_status
           FROM op_purchase_order po
           JOIN op_purchase_link pl ON pl.purchase_order_id = po.id AND pl.package_id IS NOT NULL
           JOIN op_package p ON p.id = pl.package_id
           JOIN op_ozon_order o ON o.id = p.ozon_order_id
          WHERE po.platform = ? AND po.purchase_sn = ?
          ORDER BY p.id DESC`
      );
    }
    return _linkedPackagesStmt.all(plat, sn).map((r) => ({
      id: r.id,
      packageNo: r.package_no,
      postingNumber: r.posting_number,
      orderNumber: r.order_number,
      operateStatus: r.operate_status,
      ozonStatus: r.ozon_status,
    }));
  } catch (e) {
    logger.warn({ platform, purchaseSn: sn, err: e?.message }, '[pre-purchase] 查询关联包裹失败');
    return [];
  }
}

// ── 批量检查平台订单是否已关联 Ozon 包裹(2026-11-16)──
// body: { items: [{ platform, purchaseSn }] } → { linked: { "platform:sn": packageCount } }
// 用于新增预采购时标记"该平台订单已在现有采购中关联了 Ozon 包裹"。
router.post('/admin/api/pre-purchase/check-linked', (req, res, next) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    const linked = {};
    const stmt = db.prepare(
      `SELECT COUNT(DISTINCT pl.package_id) AS n
       FROM op_purchase_order po
       JOIN op_purchase_link pl ON pl.purchase_order_id = po.id
       WHERE po.platform = ? AND po.purchase_sn = ? AND pl.package_id IS NOT NULL`
    );
    for (const it of items) {
      const rawPlatform = String(it?.platform || '').toLowerCase();
      const plat = PURCHASE_PLATFORM[rawPlatform] || it?.platform;
      const sn = String(it?.purchaseSn || '').trim();
      if (!plat || !sn) continue;
      const n = Number(stmt.get(String(plat), sn)?.n) || 0;
      if (n > 0) linked[`${it.platform}:${sn}`] = n;
    }
    res.json(ok({ linked }));
  } catch (e) {
    next(e);
  }
});

// ── 新增预采购 ──
router.post('/admin/api/pre-purchase/create', (req, res, next) => {
  try {
    const b = req.body || {};
    const platform = String(b.platform || '').trim();
    if (!platform) throw new ApiError(ErrorCode.VALIDATION_ERROR, 'platform 必填');
    const purchaseSn = b.purchaseSn != null ? String(b.purchaseSn).trim() : null;
    const itemsJson = JSON.stringify(Array.isArray(b.items) ? b.items : (Array.isArray(b.platformGoods) ? b.platformGoods : []));
    const platformGoodsJson = JSON.stringify(Array.isArray(b.platformGoods) ? b.platformGoods : []);
    const now = nowIso();
    const r = db.prepare(
      `INSERT INTO op_pre_purchase
        (platform, purchase_sn, buyer_account, buyer_user_id, seller_name, payment_amount, goods_amount,
         items_json, platform_goods_json, logistics_company, logistics_no, po_status, pay_at, note,
         receive_status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)`
    ).run(
      platform,
      purchaseSn || null,
      b.buyerAccount != null ? String(b.buyerAccount) : null,
      b.buyerUserId != null ? String(b.buyerUserId) : null,
      b.sellerName != null ? String(b.sellerName) : null,
      round2(b.paymentAmount),
      round2(b.goodsAmount),
      itemsJson,
      platformGoodsJson,
      b.logisticsCompany != null ? String(b.logisticsCompany) : null,
      b.logisticsNo != null ? String(b.logisticsNo).trim() : null,
      b.poStatus != null ? String(b.poStatus) : null,
      b.payAt != null ? String(b.payAt) : null,
      b.note != null ? String(b.note) : null,
      now,
      now
    );
    res.json(ok({ id: Number(r.lastInsertRowid), purchaseSn }));
  } catch (e) {
    next(e);
  }
});

// ── 修改 ──
router.put('/admin/api/pre-purchase/update/:id', (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!id) throw new ApiError(ErrorCode.VALIDATION_ERROR, 'id 必填');
    const b = req.body || {};
    const sets = [];
    const args = [];
    if (b.logisticsNo !== undefined) { sets.push('logistics_no = ?'); args.push(b.logisticsNo != null ? String(b.logisticsNo).trim() : null); }
    if (b.logisticsCompany !== undefined) { sets.push('logistics_company = ?'); args.push(b.logisticsCompany != null ? String(b.logisticsCompany) : null); }
    if (b.note !== undefined) { sets.push('note = ?'); args.push(b.note != null ? String(b.note) : null); }
    if (b.poStatus !== undefined) { sets.push('po_status = ?'); args.push(b.poStatus != null ? String(b.poStatus) : null); }
    if (!sets.length) throw new ApiError(ErrorCode.VALIDATION_ERROR, '无可更新字段');
    sets.push('updated_at = ?');
    args.push(nowIso(), id);
    db.prepare(`UPDATE op_pre_purchase SET ${sets.join(', ')} WHERE id = ?`).run(...args);
    res.json(ok({ id }));
  } catch (e) {
    next(e);
  }
});

// ── 删除 ──
router.delete('/admin/api/pre-purchase/delete/:id', (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!id) throw new ApiError(ErrorCode.VALIDATION_ERROR, 'id 必填');
    const r = db.prepare(`DELETE FROM op_pre_purchase WHERE id = ?`).run(id);
    res.json(ok({ removed: r.changes || 0 }));
  } catch (e) {
    next(e);
  }
});

/** 内部:标记签收(幂等,已签收跳过) */
function markReceived(ids, by) {
  const list = (ids || []).map(Number).filter((x) => Number.isFinite(x) && x > 0);
  if (!list.length) return 0;
  const now = nowIso();
  const ph = list.map(() => '?').join(',');
  const r = db.prepare(
    `UPDATE op_pre_purchase SET receive_status='received', received_at=?, received_by=?, updated_at=?
     WHERE id IN (${ph}) AND receive_status='pending'`
  ).run(now, by || 'manual', now, ...list);
  return r.changes || 0;
}

/** 内部:标记已使用(仅已签收可标记,幂等) */
function markUsed(ids) {
  const list = (ids || []).map(Number).filter((x) => Number.isFinite(x) && x > 0);
  if (!list.length) return 0;
  const now = nowIso();
  const ph = list.map(() => '?').join(',');
  const r = db.prepare(
    `UPDATE op_pre_purchase SET receive_status='used', used_at=?, updated_at=?
     WHERE id IN (${ph}) AND receive_status='received'`
  ).run(now, now, ...list);
  return r.changes || 0;
}

// ── 签收(ids 或 logisticsNo)──
router.post('/admin/api/pre-purchase/receive', (req, res, next) => {
  try {
    const b = req.body || {};
    let ids = Array.isArray(b.ids) ? b.ids : [];
    // 按快递单号签收:匹配所有 pending 记录
    if (!ids.length && b.logisticsNo) {
      const code = String(b.logisticsNo).trim();
      const rows = db
        .prepare(`SELECT id FROM op_pre_purchase WHERE receive_status='pending' AND instr(logistics_no, ?) > 0`)
        .all(code);
      ids = rows.map((r) => r.id);
    }
    const changed = markReceived(ids, b.by || 'manual');
    res.json(ok({ received: changed }));
  } catch (e) {
    next(e);
  }
});

// ── 标记已使用完(签收后的预采购)──
router.post('/admin/api/pre-purchase/use', (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const changed = markUsed(ids);
    res.json(ok({ used: changed }));
  } catch (e) {
    next(e);
  }
});

// ── 扫描签收用:按快递单号查 pending 预采购(不签收,供二次确认)──
router.post('/admin/api/pre-purchase/receive-by-code', (req, res, next) => {
  try {
    const code = String(req.body?.logisticsNo || req.body?.code || '').trim();
    if (!code) return res.json(ok({ matches: [] }));
    const rows = db
      .prepare(
        `SELECT * FROM op_pre_purchase WHERE receive_status='pending' AND instr(logistics_no, ?) > 0 ORDER BY id DESC LIMIT 20`
      )
      .all(code);
    res.json(ok({ matches: rows.map(rowToItem) }));
  } catch (e) {
    next(e);
  }
});

// ── 物流轨迹定时同步(2026-11-16):每小时拉取待收货预采购的快递轨迹 ──
const TRACE_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const TRACE_PER_ROUND = 200;
const TRACE_REQUEST_INTERVAL_MS = 1500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let traceSyncing = false;
let traceLastRun = null;
let traceLastResult = null;

/** 账号解析(2026-11-25):buyer_account 常为空(平台订单列表不回带账号),直接传给
 *  浏览器管理器会抛 "未知账号别名" 导致轨迹/公司名永远拉不到;按平台回落到已配置账号
 *  (与 purchase-logistics-poller 阶段C 同策略)。1688 优先选带 OpenAPI token 的账号。 */
function resolveAccount(platform, account) {
  const key = platform === 'yangkeduo' || platform === 'pdd' ? 'pdd'
    : platform === '1688' || platform === 'ali1688' ? 'ali1688'
    : platform === 'taobao' ? 'taobao'
    : platform === 'xianyu' ? 'xianyu' : '';
  const list = (key && config.platformAccounts[key]) || [];
  if (account && list.includes(account)) return account;
  if (key === 'ali1688') return list.find((a) => hasAliOpenApiToken(a)) || list[0] || '';
  return list[0] || '';
}

async function fetchTraceForRow(row) {
  const platform = String(row.platform || '');
  const sn = row.purchase_sn;
  const account = resolveAccount(platform, row.buyer_account || '');
  if (!sn) return null;
  try {
    if (platform === 'yangkeduo' || platform === 'pdd') {
      if (!account) return null;
      const r = await getPddTrace(sn, row.logistics_no, account);
      return { steps: r?.steps || [], shippingName: r?.shippingName, trackingNumber: r?.trackingNumber };
    }
    if (platform === '1688' || platform === 'ali1688') {
      if (!hasAliOpenApiToken(account)) return null;
      // 单号/公司可能创建时缺失(OpenAPI 列表不带物流):补查一次,失败不影响轨迹
      let shippingName = '';
      let trackingNumber = '';
      try {
        const info = await getLogisticsForOrder(sn, account);
        shippingName = info.logisticsCompany || '';
        trackingNumber = info.logisticsNo || '';
      } catch { /* 未发货/接口限流:跳过 */ }
      const r = await getTraceForOrder(sn, account);
      return { steps: r?.steps || [], shippingName, trackingNumber };
    }
    if (platform === 'taobao') {
      if (!account) return null;
      const r = await getTaobaoTrace(sn, account);
      return { steps: r?.steps || [], shippingName: r?.shippingName, trackingNumber: r?.expressId };
    }
    if (platform === 'xianyu') {
      if (!account) return null;
      const r = await getXianyuTrace(sn, account);
      return { steps: r?.steps || [], shippingName: r?.shippingName, trackingNumber: r?.trackingNumber };
    }
  } catch (e) {
    logger.warn({ purchaseSn: sn, platform, err: e?.message }, '[pre-purchase] 轨迹查询失败');
  }
  return null;
}

/** 平台查询结果写库(2026-11-25 从批量同步抽出,单行"更新物流"复用):
 *  轨迹非空才覆盖轨迹;公司名有值且库中为空时回填;单号仅在库中为空时回填
 *  (保留用户手填签收匹配键)。返回 { updated, steps, logisticsCompany, logisticsNo } */
function writeTraceForRow(r, t) {
  if (!t) return { updated: false, steps: 0 };
  const steps = Array.isArray(t.steps) ? t.steps : [];
  const shippingName = String(t.shippingName || '').trim();
  const trackingNumber = String(t.trackingNumber || '').trim();
  if (!steps.length && !shippingName && !trackingNumber) return { updated: false, steps: 0 };
  const sets = [];
  const args = [];
  if (steps.length) {
    const latest = steps[0] || {};
    sets.push('trace_json = ?', 'last_trace_at = ?', 'last_trace_desc = ?');
    args.push(JSON.stringify(steps), latest.acceptTime || null, String(latest.remark || '').slice(0, 500));
  }
  if (!r.logistics_no && trackingNumber) { sets.push('logistics_no = ?'); args.push(trackingNumber); }
  if (shippingName) { sets.push("logistics_company = COALESCE(NULLIF(logistics_company, ''), ?)"); args.push(shippingName); }
  if (!sets.length) return { updated: false, steps: 0 };
  sets.push('updated_at = ?');
  args.push(nowIso(), r.id);
  db.prepare(`UPDATE op_pre_purchase SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  return {
    updated: true,
    steps: steps.length,
    logisticsCompany: r.logistics_company || shippingName || '',
    logisticsNo: r.logistics_no || trackingNumber || '',
  };
}

async function runPrePurchaseTraceSync() {
  if (traceSyncing) return { running: true };
  traceSyncing = true;
  const startedAt = nowIso();
  let scanned = 0, updated = 0, failed = 0;
  try {
    const rows = db
      .prepare(
        `SELECT id, platform, purchase_sn, buyer_account, logistics_no FROM op_pre_purchase
         WHERE receive_status = 'pending' AND purchase_sn IS NOT NULL AND length(purchase_sn) > 0
         ORDER BY id DESC LIMIT ?`
      )
      .all(TRACE_PER_ROUND);
    scanned = rows.length;
    for (const r of rows) {
      const t = await fetchTraceForRow(r);
      const res = writeTraceForRow(r, t);
      if (res.updated) {
        updated++;
      } else {
        failed++;
      }
      await sleep(TRACE_REQUEST_INTERVAL_MS);
    }
  } catch (e) {
    logger.warn({ err: e?.message }, '[pre-purchase] 轨迹同步异常');
  } finally {
    traceSyncing = false;
    traceLastRun = startedAt;
    traceLastResult = { scanned, updated, failed, finishedAt: nowIso() };
  }
  return traceLastResult;
}

// 手动触发轨迹同步(前端"同步物流轨迹"按钮)
router.post('/admin/api/pre-purchase/sync-trace', (_req, res) => {
  runPrePurchaseTraceSync().catch(() => {});
  res.json(ok({ started: true }));
});

// 单行更新物流(列表"更新物流"按钮,2026-11-25):立即拉取该行轨迹+快递公司/单号
router.post('/admin/api/pre-purchase/sync-trace-row/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const row = db
      .prepare(
        `SELECT id, platform, purchase_sn, buyer_account, logistics_no, logistics_company
         FROM op_pre_purchase WHERE id = ?`
      )
      .get(id);
    if (!row) throw new ApiError(ErrorCode.RESOURCE_NOT_FOUND, '预采购不存在');
    const t = await fetchTraceForRow(row);
    const result = writeTraceForRow(row, t);
    if (!result.updated) {
      res.json(ok({ id, updated: false, steps: 0, message: '暂无物流信息(可能未发货或平台登录态失效)' }));
      return;
    }
    res.json(ok({ id, ...result }));
  } catch (e) { next(e); }
});

// 轨迹同步状态(前端轮询)
router.get('/admin/api/pre-purchase/sync-trace-status', (_req, res) => {
  res.json(ok({ running: traceSyncing, lastRun: traceLastRun, lastResult: traceLastResult }));
});

// 定时:每小时一次,首轮延迟 90s 避开启动高峰
setTimeout(() => { runPrePurchaseTraceSync().catch(() => {}); }, 90 * 1000);
setInterval(() => { runPrePurchaseTraceSync().catch(() => {}); }, TRACE_SYNC_INTERVAL_MS);

export default router;
