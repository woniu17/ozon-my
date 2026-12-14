// 订单处理 DAO(2026-08,个人自发货模式)
// 表结构见 schema.sql op_* 系列;设计文档: docs/采购订单-Ozon订单关联管理-功能设计.md
// 关键语义:
//   - operate_status 只前进不回退(采购提交/打单/Ozon状态联动均为事件驱动推进)
//   - purchase_amount 回写在 ozon_order_item 上(取消关联时冲回)
//   - 提交采购信息 → 包裹直接流转 wait_stock(待入库;到货进度以 arrived_at 标记展示,不阻塞)
import { randomUUID } from 'node:crypto';
import { db } from '../../index.js';
import { recomputeAggregates } from './purchase-sync-dao.js';
import { imageCacheUrlFor, ensureImageCached, stripImageSizeSuffix } from '../../../services/order-image-cache.js';

// operate_status 前进序( cancelled / returned 独立,任意状态可进 )
// 新流程(2026-11):待采购 → 待入库 → 待打单 → 待发运 → 交运中 → 集运中 → 已签收 → 已成功
const OPERATE_RANK = {
  wait_process: 0,
  wait_stock: 1,
  wait_stick: 2,
  wait_dispatch: 3,
  dispatching: 4,
  delivering: 5,
  signed: 6,
  settled: 7,
};

function nowIso() {
  return new Date().toISOString();
}

// node:sqlite(DatabaseSync) 无 db.transaction(),用显式事务
// (project memory:使用 db.transaction 会 500)
function runInTx(fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

// 包裹号:MS + yyMMddHHmmss + 6位随机(对齐妙手 MS20260829... 格式)
// 随机 6 位(100万):全量同步实测同秒最多创建 68 个包裹,3 位随机生日碰撞概率 >90%
// 必撞 UNIQUE(2026-09-15 全量回补 5/6 店失败根因);6 位后碰撞概率 ~0.002%
function genPackageNo() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const ts =
    String(d.getFullYear()).slice(2) +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds());
  const rand = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0');
  return `MS${ts}${rand}`;
}

// ── 订单同步落库 ─────────────────────────────────────────────

/** upsert Ozon 订单(posting)→ 返回订单 id
 *  注意:ON CONFLICT DO UPDATE 路径下 lastInsertRowid 不可靠(可能为 0/陈旧值),
 *  统一 upsert 后按唯一键 SELECT 反查真实 id,否则后续子表 INSERT 触发 FK 失败
 */
function upsertOrder(storeId, p) {
  const now = nowIso();
  const products = Array.isArray(p.products) ? p.products : [];
  // v4 实测:products[].price 为 {amount, currency} 对象;兜底 financial_data 数字价
  let orderAmount = 0;
  for (const pr of products) {
    const amount =
      Number(typeof pr.price === 'object' ? pr.price?.amount : pr.price) || 0;
    orderAmount += amount * (Number(pr.quantity) || 1);
  }
  const dm = p.delivery_method || {};
  db
    .prepare(
      `INSERT INTO op_ozon_order (
        store_id, posting_number, order_id, order_number, parent_posting_number,
        status, substatus, in_process_at, shipment_date, delivering_date,
        currency, order_amount, buyer_id, buyer_name, buyer_city,
        delivery_method_name, warehouse_name, tpl_integration_type, is_express,
        cancellation_json, raw_json, first_synced_at, last_synced_at, gmt_create, gmt_modified
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(store_id, posting_number) DO UPDATE SET
        order_id = excluded.order_id,
        order_number = excluded.order_number,
        parent_posting_number = excluded.parent_posting_number,
        status = excluded.status,
        substatus = excluded.substatus,
        in_process_at = excluded.in_process_at,
        shipment_date = excluded.shipment_date,
        delivering_date = excluded.delivering_date,
        order_amount = excluded.order_amount,
        buyer_id = excluded.buyer_id,
        buyer_name = excluded.buyer_name,
        buyer_city = excluded.buyer_city,
        delivery_method_name = excluded.delivery_method_name,
        warehouse_name = excluded.warehouse_name,
        tpl_integration_type = excluded.tpl_integration_type,
        is_express = excluded.is_express,
        cancellation_json = excluded.cancellation_json,
        raw_json = excluded.raw_json,
        last_synced_at = excluded.last_synced_at,
        gmt_modified = excluded.gmt_modified`
    )
    .run(
      storeId,
      String(p.posting_number || ''),
      p.order_id ? Number(p.order_id) : null,
      p.order_number || null,
      p.parent_posting_number || null,
      p.status || null,
      p.substatus || null,
      p.in_process_at || null,
      p.shipment_date || null,
      p.delivering_date || null,
      'CNY',
      Math.round(orderAmount * 100) / 100,
      p.customer?.customer_id ? String(p.customer.customer_id) : null,
      p.customer?.name || null,
      p.customer?.address?.city || p.analytics_data?.city || null,
      dm.name || null,
      dm.warehouse || p.analytics_data?.warehouse || null,
      p.tpl_integration_type || null,
      p.is_express ? 1 : 0,
      p.cancellation ? JSON.stringify(p.cancellation) : null,
      JSON.stringify(p),
      now,
      now,
      now,
      now
    );
  const found = db
    .prepare(`SELECT id FROM op_ozon_order WHERE store_id = ? AND posting_number = ?`)
    .get(storeId, String(p.posting_number || ''));
  return found.id;
}

/** 同步产品行:upsert by (order, sku, offer_id);删除 Ozon 侧已不存在的行(保留 purchase_amount) */
function syncOrderItems(ozonOrderId, products) {
  const now = nowIso();
  const upsert = db.prepare(
    `INSERT INTO op_ozon_order_item (ozon_order_id, sku, offer_id, title, quantity, price, currency_code, gmt_create, gmt_modified)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(ozon_order_id, sku, offer_id) DO UPDATE SET
       title = excluded.title,
       quantity = excluded.quantity,
       price = excluded.price,
       currency_code = excluded.currency_code,
       gmt_modified = excluded.gmt_modified`
  );
  const seen = [];
  for (const pr of Array.isArray(products) ? products : []) {
    const sku = pr.sku ? Number(pr.sku) : null;
    const offerId = pr.offer_id != null ? String(pr.offer_id) : '';
    const price =
      Number(typeof pr.price === 'object' ? pr.price?.amount : pr.price) || 0;
    upsert.run(ozonOrderId, sku, offerId, pr.name || null, Number(pr.quantity) || 1, price, 'CNY', now, now);
    seen.push({ sku, offerId });
  }
  // 删除已不存在的行(注意保留关联了采购的行:被采购关联的产品行不允许静默删除)
  const rows = db
    .prepare(`SELECT id, sku, offer_id FROM op_ozon_order_item WHERE ozon_order_id = ?`)
    .all(ozonOrderId);
  const del = db.prepare(
    `DELETE FROM op_ozon_order_item WHERE id = ? AND id NOT IN (SELECT ozon_order_item_id FROM op_purchase_link WHERE ozon_order_item_id = op_ozon_order_item.id)`
  );
  for (const r of rows) {
    const still = seen.some(
      (s) => String(s.sku) === String(r.sku) && String(s.offerId) === String(r.offer_id)
    );
    if (!still) del.run(r.id);
  }
}

/** 确保包裹存在(一个 posting = 一个包裹)→ 返回包裹 id */
function ensurePackage(ozonOrderId, storeId, posting) {
  const found = db
    .prepare(`SELECT id FROM op_package WHERE ozon_order_id = ?`)
    .get(ozonOrderId);
  if (found) return found.id;
  const now = nowIso();
  const ins = db.prepare(
    `INSERT INTO op_package (package_no, ozon_order_id, store_id, operate_status, logistics_no, last_delivery_at, gmt_create, gmt_modified)
     VALUES (?, ?, ?, 'wait_process', ?, ?, ?, ?)`
  );
  // UNIQUE(package_no) 冲突兜底:重新生成重试(6 位随机下极罕见,防御极端批量)
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = ins.run(
        genPackageNo(),
        ozonOrderId,
        storeId,
        String(posting.posting_number || ''),
        posting.shipment_date || null,
        now,
        now
      );
      return Number(r.lastInsertRowid);
    } catch (e) {
      if (!/UNIQUE constraint failed: op_package\.package_no/.test(String(e?.message))) throw e;
    }
  }
  throw new Error('package_no 生成冲突重试次数耗尽');
}

/** Ozon 状态联动(只前进,不回退;cancelled 任意状态可进) */
function applyOzonStatus(packageId, ozonStatus, { deliveringDate, shipmentDate } = {}) {
  const pkg = db.prepare(`SELECT * FROM op_package WHERE id = ?`).get(packageId);
  if (!pkg || pkg.is_ignored) return;
  const now = nowIso();
  const sets = [];
  const vals = [];

  const rank = (s) => OPERATE_RANK[s] ?? -1;
  const advanceTo = (target) => {
    if (rank(target) > rank(pkg.operate_status)) {
      sets.push('operate_status = ?');
      vals.push(target);
    }
  };

  if (ozonStatus === 'cancelled' || ozonStatus === 'not_accepted') {
    if (pkg.operate_status !== 'cancelled') {
      sets.push('operate_status = ?');
      vals.push('cancelled');
    }
  } else if (
    ozonStatus === 'delivering' ||
    ozonStatus === 'driver_pickup'
  ) {
    // 集运中(Ozon 在途):推进到 delivering
    advanceTo('delivering');
    if (!pkg.is_shipped) {
      sets.push('is_shipped = 1');
    }
    if (!pkg.shipped_at) {
      sets.push('shipped_at = ?');
      vals.push(deliveringDate || now);
    }
  } else if (ozonStatus === 'delivered') {
    // 已签收:推进到 signed + 写 delivered_at
    advanceTo('signed');
    if (!pkg.is_shipped) {
      sets.push('is_shipped = 1');
    }
    if (!pkg.shipped_at) {
      sets.push('shipped_at = ?');
      vals.push(deliveringDate || now);
    }
    if (!pkg.delivered_at) {
      // 签收时间近似(2026-09-23):Ozon API 无签收时间戳,取三者最小值——
      //   ① 同步时刻 now(正常单 fast 轮 2 分钟内即观察到 delivered,最准)
      //   ② 承诺送达窗口终点 analytics_data.delivery_date_end(实测 100% 有值:
      //      PVZ 1 小时窗口 / Courier 当日窗口;从订单 raw_json 提取,所有调用链路统一)
      //   ③ 退货时间 return_at(已退货单签收必早于退货)
      // 修复背景:此前直接用同步时刻,历史回补/已退货单会写出 delivered_at > return_at
      // 的倒挂时间(2026-09-23 排查全库 17 单,delivered_at 全错写为同轮同步时刻)。
      const ddEnd = db
        .prepare(
          `SELECT json_extract(raw_json, '$.analytics_data.delivery_date_end') AS v
           FROM op_ozon_order WHERE id = ?`
        )
        .get(pkg.ozon_order_id)?.v;
      const cands = [now];
      if (ddEnd) cands.push(ddEnd);
      if (pkg.return_at) cands.push(pkg.return_at);
      sets.push('delivered_at = ?');
      vals.push(cands.reduce((min, x) => (x < min ? x : min)));
    }
  }
  // ★ 新流程(2026-11):Ozon 状态联动不再推进采购前状态 ——
  //   待采购/待入库/待打单/待发运/交运中 的流转由本地动作驱动(提交采购/入库/打印面单/确认发运),
  //   Ozon 状态仅供展示与幂等校准;同步仅推进物流阶段:
  //     delivering/driver_pickup → delivering(集运中), delivered → signed(已签收), cancelled → cancelled。
  //   awaiting_packaging / awaiting_approve / awaiting_registration / awaiting_deliver / arbitration → 维持当前操作状态

  if (shipmentDate) {
    sets.push('last_delivery_at = ?');
    vals.push(shipmentDate);
  }
  if (sets.length === 0) return;
  sets.push('gmt_modified = ?');
  vals.push(now);
  db.prepare(`UPDATE op_package SET ${sets.join(', ')} WHERE id = ?`).run(...vals, packageId);
}

/** 同步单个 posting(订单+产品行+包裹+状态联动) */
function syncPosting(storeId, p) {
  const orderId = upsertOrder(storeId, p);
  syncOrderItems(orderId, p.products);
  const packageId = ensurePackage(orderId, storeId, p);
  applyOzonStatus(packageId, p.status, {
    deliveringDate: p.delivering_date,
    shipmentDate: p.shipment_date,
  });
  // 拆单对账:子件到达 / 母件被触碰且有子件 → 自动迁移采购关联(幂等,失败不影响同步)
  reconcileSplitForPosting(storeId, String(p.posting_number || ''));
  return { orderId, packageId };
}

// ── 飞书通知去重标记(2026-09-20,webhook 与 API 轮询兜底共用)────
// 背景:Ozon 检测服务响应不及时会停推 webhook,新订单/揽收/取货点/签收无飞书通知;
//      API 轮询同步(order-sync)对未通知的订单补发,webhook 链路正常发通知。
// 标记列非空=已通知(或已被人领取),NULL=未通知。
// stateKey: new_order(新订单)/pickup(揽收)/pickup_point(到达取货点)/received(签收)
//          /stocking(入库,2026-09-22:入库动作本地发+webhook 双链路)
//          /cancel(取消,2026-09-22:webhook+API 轮询兜底双链路)
const FEISHU_NOTIFY_COLUMNS = {
  new_order: 'feishu_notified_at',
  pickup: 'feishu_pickup_notified_at',
  pickup_point: 'feishu_pickup_point_notified_at',
  received: 'feishu_received_notified_at',
  stocking: 'feishu_stocking_notified_at',
  cancel: 'feishu_cancel_notified_at',
};

/** 飞书通知标记查询(webhook 发通知前防重复:API 兜底已发过的跳过) */
function isFeishuNotified(storeId, postingNumber, stateKey = 'new_order') {
  const col = FEISHU_NOTIFY_COLUMNS[stateKey];
  if (!col) return true; // 未知 stateKey 保守视为已通知(跳过发送)
  return !!db
    .prepare(
      `SELECT 1 FROM op_ozon_order
       WHERE store_id = ? AND posting_number = ? AND ${col} IS NOT NULL`
    )
    .get(storeId, String(postingNumber || ''));
}

/** 原子领取通知权:未打标且下单时间 ≥ cutoff 才成功(防 mid/slow 轮回溯历史订单通知风暴) */
function claimFeishuNotify(storeId, postingNumber, cutoffIso, stateKey = 'new_order') {
  const col = FEISHU_NOTIFY_COLUMNS[stateKey];
  if (!col) return false;
  const r = db
    .prepare(
      `UPDATE op_ozon_order SET ${col} = ?
       WHERE store_id = ? AND posting_number = ?
         AND ${col} IS NULL AND in_process_at >= ?`
    )
    .run(new Date().toISOString(), storeId, String(postingNumber || ''), cutoffIso);
  return r.changes > 0;
}

/** 释放通知标记(发送失败回滚,下轮 API 同步自动重试) */
function releaseFeishuNotify(storeId, postingNumber, stateKey = 'new_order') {
  const col = FEISHU_NOTIFY_COLUMNS[stateKey];
  if (!col) return;
  db
    .prepare(
      `UPDATE op_ozon_order SET ${col} = NULL
       WHERE store_id = ? AND posting_number = ?`
    )
    .run(storeId, String(postingNumber || ''));
}

/** 打通知标记(webhook 链路发送成功后调用;订单行不存在时静默跳过) */
function markFeishuNotified(storeId, postingNumber, stateKey = 'new_order') {
  const col = FEISHU_NOTIFY_COLUMNS[stateKey];
  if (!col) return;
  db
    .prepare(
      `UPDATE op_ozon_order SET ${col} = ?
       WHERE store_id = ? AND posting_number = ?`
    )
    .run(new Date().toISOString(), storeId, String(postingNumber || ''));
}

// ── 拆单采购关联迁移(2026-09-18)─────────────────────────────
// 设计文档: docs/拆单采购迁移-概要设计.md
// Ozon 拆单:母件 item 数量减少(如 2→1),同时新增子件货件(parent_posting_number 指向母件)。
// 已关联的采购全部留在母件 → 母件多采、子件缺采、采购状态与利润失真。
// 迁移规则(对每个子件 × 共同 SKU):
//   movable(母件富余)= 母件该 SKU 关联数量 − item.quantity
//   deficit(子件缺口)= 子件 item.quantity − 子件该 SKU 已关联数量
//   k = min(movable, deficit),按 FIFO(link.id 升序)从母件关联行逐行拆:
//   - 金额按数量比例分摊到分、余数归母件,总数量/总金额守恒
//   - 子件建行级关联(同采购单+item 已有则累加)
// 安全边界:单一 SKU 包裹的包裹级关联触碰时顺带升级为行级(修正 item 已采不计数);
//   多 SKU + 包裹级关联无法判定归属 SKU / 母件搁置 → 不自动,子件 note 提示转人工;
//   子件已采足 deficit=0 自然跳过;幂等可重入(movable/deficit 收敛为 0)。

function insertSplitAudit(action, storeId, target, detail) {
  db.prepare(
    `INSERT INTO audit_logs (action, target, store_id, operator, detail, ip) VALUES (?, ?, ?, 'system', ?, NULL)`
  ).run(action, target, storeId, JSON.stringify(detail));
}

/** 对单个货件执行拆单对账(同步落库后调用,幂等):
 *  触发 A:该货件是子件(有 parent) → 对账其母件
 *  触发 B:该货件是母件(有子件指向它) → 对账自身
 *  两条件可同时成立(子件再拆孙件时逐级向上收敛),时序颠倒由双触发互补
 */
function reconcileSplitForPosting(storeId, postingNumber) {
  try {
    const o = db.prepare(
      `SELECT id, posting_number, parent_posting_number FROM op_ozon_order WHERE store_id = ? AND posting_number = ?`
    ).get(storeId, postingNumber);
    if (!o) return;
    if (o.parent_posting_number && o.parent_posting_number !== o.posting_number) {
      const parent = db.prepare(
        `SELECT id, posting_number FROM op_ozon_order WHERE store_id = ? AND posting_number = ?`
      ).get(storeId, o.parent_posting_number);
      if (parent) reconcileMother(storeId, parent);
    }
    const hasChild = db.prepare(
      `SELECT 1 AS x FROM op_ozon_order WHERE store_id = ? AND parent_posting_number = ? LIMIT 1`
    ).get(storeId, o.posting_number);
    if (hasChild) reconcileMother(storeId, o);
  } catch (e) {
    // 迁移失败不阻断同步主流程(下一轮同步幂等重试)
    console.error('[reconcile-split] 拆单采购迁移失败:', postingNumber, e?.message || e);
  }
}

/**
 * 按母件:子件数量比例(M:C)计算每个采购行应分配给子件的目标数量。
 * 2026-11-09(二改):用户明确"每个采购单的金额按母件:子件数量比例分配"(如 3:2),
 * 取代之前试行的"均匀分配"(母件4:4/子件1:1不符合 3:2)。
 * 总目标 = round(各行合计 × C/(M+C)),各行按最大余数法取整,保证目标总和一致。
 * rows: [{ totalQty: 母件+子件在该采购单的合计数量, childQty: 子件已有 }]
 * 返回与 rows 等长的目标子件数量数组。
 */
function proportionalChildTargets(motherQty, childQty, rows) {
  const n = rows.length;
  const targets = new Array(n).fill(0);
  if (!n || motherQty + childQty <= 0) return targets;
  const ratio = childQty / (motherQty + childQty);
  const sumTotal = rows.reduce((s, r) => s + r.totalQty, 0);
  const targetTotal = Math.round(sumTotal * ratio);
  if (targetTotal <= 0) return targets;
  const exact = rows.map((r) => r.totalQty * ratio);
  for (let i = 0; i < n; i++) targets[i] = Math.floor(exact[i]);
  let remain = targetTotal - targets.reduce((a, b) => a + b, 0);
  const order = exact
    .map((v, i) => ({ frac: v - Math.floor(v), idx: i }))
    .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let j = 0; j < order.length && remain > 0; j++) {
    targets[order[j].idx] += 1;
    remain -= 1;
  }
  return targets;
}

/** 以母件为单位执行迁移(核心算法,内部事务,幂等) */
function reconcileMother(storeId, mother) {
  const pkg = db.prepare(`SELECT id, is_ignored FROM op_package WHERE ozon_order_id = ?`).get(mother.id);
  if (!pkg || pkg.is_ignored) return { migrated: 0, upgraded: 0 };
  const children = db.prepare(
    `SELECT id, posting_number FROM op_ozon_order WHERE store_id = ? AND parent_posting_number = ?`
  ).all(storeId, mother.posting_number);
  if (!children.length) return { migrated: 0, upgraded: 0 };

  return runInTx(() => {
    const items = db.prepare(
      `SELECT id, sku, offer_id, quantity FROM op_ozon_order_item WHERE ozon_order_id = ?`
    ).all(mother.id);
    const links = db.prepare(
      `SELECT * FROM op_purchase_link WHERE package_id = ? ORDER BY id`
    ).all(pkg.id);
    const audit = { mother: mother.posting_number, upgraded: [], moves: [], manualNotes: [] };

    // ── 包裹级关联处理(设计 §4.5)──
    // 单一 SKU 包裹 → 顺带升级为行级;多 SKU + 包裹级 → 整体跳过转人工
    const packageLevel = links.filter((l) => l.ozon_order_item_id == null);
    let needManual = false;
    if (packageLevel.length) {
      if (items.length === 1) {
        const itemId = items[0].id;
        for (const pl of packageLevel) {
          // 同采购单已有行级关联 → 合并累加后删包裹级行(避免表达式唯一索引冲突)
          const rowLevel = db.prepare(
            `SELECT id FROM op_purchase_link WHERE purchase_order_id = ? AND package_id = ? AND ozon_order_item_id = ?`
          ).get(pl.purchase_order_id, pkg.id, itemId);
          if (rowLevel) {
            db.prepare(
              `UPDATE op_purchase_link SET allocated_amount = allocated_amount + ?, quantity = quantity + ? WHERE id = ?`
            ).run(pl.allocated_amount, pl.quantity, rowLevel.id);
            db.prepare(`DELETE FROM op_purchase_link WHERE id = ?`).run(pl.id);
          } else {
            db.prepare(`UPDATE op_purchase_link SET ozon_order_item_id = ? WHERE id = ?`).run(itemId, pl.id);
          }
          audit.upgraded.push({ purchaseOrderId: pl.purchase_order_id, quantity: pl.quantity, amount: pl.allocated_amount });
        }
      } else {
        needManual = true;
      }
    }

    if (needManual) {
      for (const c of children) {
        db.prepare(
          `UPDATE op_package SET note = CASE WHEN note IS NULL OR note = '' THEN ? ELSE note || char(10) || ? END, gmt_modified = ?
           WHERE ozon_order_id = ?`
        ).run('拆单采购需人工迁移', '拆单采购需人工迁移', nowIso(), c.id);
        audit.manualNotes.push(c.posting_number);
      }
      insertSplitAudit('order.splitPurchaseManual', storeId, mother.posting_number, audit);
      return { migrated: 0, upgraded: 0, manual: true };
    }

    // ── 数量迁移(设计 §4.1-4.4)──
    // 母件关联行按 item 分组(升级后重读;内存中随拆行同步扣减,多子件迭代时 movable 收敛)
    const freshLinks = db.prepare(`SELECT * FROM op_purchase_link WHERE package_id = ? ORDER BY id`).all(pkg.id);
    const linksByItem = new Map();
    for (const l of freshLinks) {
      if (l.ozon_order_item_id == null) continue;
      if (!linksByItem.has(l.ozon_order_item_id)) linksByItem.set(l.ozon_order_item_id, []);
      linksByItem.get(l.ozon_order_item_id).push(l);
    }
    const motherItemByKey = new Map(items.map((it) => [`${it.sku}\u0000${it.offer_id}`, it]));
    let touched = false;

    // 2026-11-16 修复:多子件时母件被过度迁移(如 1 母件+2 子件各 1 件,逐个子件按 M:C 迁移导致母件剩 0)。
    // ① 母件关联行 quantity 用"迁移前快照"(不随迭代递减),② 比例分母用"母件+所有子件"总量。
    const originalQtyByLinkId = new Map();
    for (const ls of linksByItem.values()) for (const l of ls) originalQtyByLinkId.set(l.id, l.quantity);
    const childQtyByItem = new Map(); // 母件 item id → 所有子件该 SKU 数量总和
    for (const ch of children) {
      const chPkg = db.prepare(`SELECT id, is_ignored FROM op_package WHERE ozon_order_id = ?`).get(ch.id);
      if (!chPkg || chPkg.is_ignored) continue;
      const chItems = db.prepare(`SELECT sku, offer_id, quantity FROM op_ozon_order_item WHERE ozon_order_id = ?`).all(ch.id);
      for (const ci of chItems) {
        const mi = motherItemByKey.get(`${ci.sku}\u0000${ci.offer_id}`);
        if (mi) childQtyByItem.set(mi.id, (childQtyByItem.get(mi.id) || 0) + (Number(ci.quantity) || 0));
      }
    }

    for (const child of children) {
      const childPkg = db.prepare(`SELECT id, is_ignored FROM op_package WHERE ozon_order_id = ?`).get(child.id);
      if (!childPkg || childPkg.is_ignored) continue;
      const childItems = db.prepare(
        `SELECT id, sku, offer_id, quantity FROM op_ozon_order_item WHERE ozon_order_id = ?`
      ).all(child.id);
      // 子件多 SKU + 包裹级关联:缺口无法定位 SKU,跳过该子件转人工
      const childHasPackageLevel = db.prepare(
        `SELECT 1 AS x FROM op_purchase_link WHERE package_id = ? AND ozon_order_item_id IS NULL LIMIT 1`
      ).get(childPkg.id);
      if (childHasPackageLevel && childItems.length > 1) {
        db.prepare(
          `UPDATE op_package SET note = CASE WHEN note IS NULL OR note = '' THEN ? ELSE note || char(10) || ? END, gmt_modified = ?
           WHERE id = ?`
        ).run('拆单采购需人工迁移', '拆单采购需人工迁移', nowIso(), childPkg.id);
        audit.manualNotes.push(child.posting_number);
        continue;
      }

      for (const cit of childItems) {
        const mItem = motherItemByKey.get(`${cit.sku}\u0000${cit.offer_id}`);
        if (!mItem) continue;
        const mLinks = linksByItem.get(mItem.id) || [];
        if (!mLinks.length) continue;

        // 子件已关联(按采购单分组;单一 SKU 子件含包裹级,多 SKU 子件仅行级)
        const childRows = db.prepare(
          `SELECT purchase_order_id, COALESCE(SUM(quantity), 0) AS qty
           FROM op_purchase_link
           WHERE package_id = ? AND (ozon_order_item_id = ? OR (ozon_order_item_id IS NULL AND ? = 1))
           GROUP BY purchase_order_id`
        ).all(childPkg.id, cit.id, childItems.length === 1 ? 1 : 0);
        const childQtyByPo = new Map(childRows.map((r) => [r.purchase_order_id, r.qty]));

        // 按母件:子件数量比例(M:C)分配:汇总母件+子件在每个采购单的合计数量,
        // 用最大余数法算出子件在每个采购单的目标数量,再迁移差值(幂等)。
        // 2026-11-16:母件行数量用迁移前快照,比例分母=母件+所有子件总量,保证多子件时母件保留份额。
        const rows = mLinks.map((ml) => ({
          totalQty: (originalQtyByLinkId.get(ml.id) ?? ml.quantity) + (childQtyByPo.get(ml.purchase_order_id) || 0),
          childQty: childQtyByPo.get(ml.purchase_order_id) || 0,
          ml,
        }));
        const allChildQty = childQtyByItem.get(mItem.id) || cit.quantity;
        const targets = proportionalChildTargets(
          mItem.quantity + Math.max(0, allChildQty - cit.quantity),
          cit.quantity,
          rows,
        );

        for (let li = 0; li < rows.length; li++) {
          const ml = rows[li].ml;
          if (!ml || ml.quantity <= 0) continue;
          const delta = targets[li] - rows[li].childQty;
          if (delta <= 0) continue;
          const take = Math.min(delta, ml.quantity);
          if (take <= 0) continue;
          const amount =
            take === ml.quantity
              ? ml.allocated_amount
              : Math.round((ml.allocated_amount * take * 100) / ml.quantity) / 100;
          // 子件建行级关联(同采购单+item 已有 → 累加)
          const existing = db.prepare(
            `SELECT id FROM op_purchase_link WHERE purchase_order_id = ? AND package_id = ? AND ozon_order_item_id = ?`
          ).get(ml.purchase_order_id, childPkg.id, cit.id);
          if (existing) {
            db.prepare(
              `UPDATE op_purchase_link SET allocated_amount = allocated_amount + ?, quantity = quantity + ? WHERE id = ?`
            ).run(amount, take, existing.id);
          } else {
            db.prepare(
              `INSERT INTO op_purchase_link (purchase_order_id, package_id, ozon_order_item_id, allocated_amount, quantity, alloc_mode, gmt_create)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).run(ml.purchase_order_id, childPkg.id, cit.id, amount, take, ml.alloc_mode || 'manual', nowIso());
          }
          // 母件行扣减(整行取尽则删)
          if (take === ml.quantity) {
            db.prepare(`DELETE FROM op_purchase_link WHERE id = ?`).run(ml.id);
          } else {
            db.prepare(
              `UPDATE op_purchase_link SET quantity = quantity - ?, allocated_amount = allocated_amount - ? WHERE id = ?`
            ).run(take, amount, ml.id);
          }
          ml.quantity -= take;
          ml.allocated_amount = Math.round((ml.allocated_amount - amount) * 100) / 100;
          audit.moves.push({
            child: child.posting_number, sku: cit.sku,
            purchaseOrderId: ml.purchase_order_id, quantity: take, amount,
          });
          touched = true;
        }
      }
    }

    // ── 聚合重算 + 留痕(母件 + 全部子件;升级/迁移均影响 item 已采)──
    if (audit.upgraded.length || touched || audit.manualNotes.length) {
      recomputeAggregates(pkg.id, items.map((i) => i.id));
      for (const c of children) {
        const cp = db.prepare(`SELECT id FROM op_package WHERE ozon_order_id = ?`).get(c.id);
        if (!cp) continue;
        const cItems = db.prepare(`SELECT id FROM op_ozon_order_item WHERE ozon_order_id = ?`).all(c.id);
        recomputeAggregates(cp.id, cItems.map((i) => i.id));
      }
      insertSplitAudit('order.splitPurchaseMigrate', storeId, mother.posting_number, audit);
    }
    return { migrated: audit.moves.length, upgraded: audit.upgraded.length, manual: audit.manualNotes.length > 0 };
  });
}

/** 更新同步游标 */
function updateSyncCursor(storeId, { count, error } = {}) {
  db.prepare(
    `INSERT INTO op_sync_cursor (store_id, sync_type, last_run_at, last_count, last_error)
     VALUES (?, 'orders', ?, ?, ?)
     ON CONFLICT(store_id, sync_type) DO UPDATE SET
       last_run_at = excluded.last_run_at,
       last_count = excluded.last_count,
       last_error = excluded.last_error`
  ).run(storeId, nowIso(), count ?? 0, error || null);
}

function getSyncCursors() {
  return db
    .prepare(`SELECT store_id AS storeId, last_run_at AS lastRunAt, last_count AS lastCount, last_error AS lastError FROM op_sync_cursor WHERE sync_type = 'orders'`)
    .all();
}

// ── 订单同步结果日志(2026-10,持久化同步历史)────────────────────
// 每次同步每店铺一行,记录触发来源/节奏/窗口/拉取数/耗时/失败原因。
// 与 op_sync_cursor(仅最近一次,覆盖式)互补,可回溯历史轮次。
function recordOrderSyncLog({
  storeId, storeName, trigger, level, since, to, count, durationMs, error, stack,
} = {}) {
  db.prepare(
    `INSERT INTO op_order_sync_log (store_id, store_name, trigger, level, since, "to", count, duration_ms, error, stack, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    storeId || '',
    storeName || storeId || '',
    trigger || 'timer',
    level || 'fast',
    since || null,
    to || null,
    count ?? 0,
    durationMs ?? 0,
    error || null,
    stack || null,
    nowIso()
  );
}

// 查询同步结果日志(倒序,可按店铺/触发来源过滤)
function getOrderSyncLogs({ limit = 50, storeId, trigger } = {}) {
  const conds = [];
  const params = [];
  if (storeId) {
    conds.push('store_id = ?');
    params.push(storeId);
  }
  if (trigger) {
    conds.push('trigger = ?');
    params.push(trigger);
  }
  let sql = `SELECT * FROM op_order_sync_log`;
  if (conds.length) sql += ` WHERE ${conds.join(' AND ')}`;
  sql += ` ORDER BY id DESC LIMIT ?`;
  params.push(Math.min(Math.max(Number(limit) || 50, 1), 500));
  return db.prepare(sql).all(...params);
}

// ── rFBS 退货同步落库(2026-09)────────────────────────────────
// 退货状态判定:state/group_state 含 cancel|reject → 退货被驳回(销售成立,不标记)
//   其余(退货运输中/已销毁/已退款)→ is_returned=1,前端归入"已退货" Tab
const RETURN_REJECTED_RE = /cancel|reject/i;
function isActiveReturn(r) {
  const st = `${r?.state?.state || ''}|${r?.state?.group_state || ''}`;
  return !RETURN_REJECTED_RE.test(st);
}

/**
 * rFBS 退货列表落库(全量 upsert,来自 /v2/returns/rfbs/list)
 * 1. op_return 逐条 upsert(return_id 主键)
 * 2. op_package 退货标记:按 store_id + logistics_no(posting_number)匹配包裹
 *    - 有生效退货 → is_returned=1 + 最新退货状态 + 最早退货时间
 *    - 已标记但当前列表无生效退货 → 重置(退货被驳回/撤销,销售成立)
 */
function upsertRfbsReturns(storeId, returns) {
  const list = Array.isArray(returns) ? returns : [];
  const now = nowIso();
  return runInTx(() => {
    const upsert = db.prepare(`
      INSERT INTO op_return (return_id, store_id, posting_number, order_number, return_number,
        sku, offer_id, product_name, price, currency, state, state_name, group_state,
        money_return_state_name, created_at, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(return_id) DO UPDATE SET
        posting_number=excluded.posting_number, order_number=excluded.order_number,
        return_number=excluded.return_number, sku=excluded.sku, offer_id=excluded.offer_id,
        product_name=excluded.product_name, price=excluded.price, currency=excluded.currency,
        state=excluded.state, state_name=excluded.state_name, group_state=excluded.group_state,
        money_return_state_name=excluded.money_return_state_name,
        created_at=excluded.created_at, synced_at=excluded.synced_at
    `);
    for (const r of list) {
      const st = r.state || {};
      upsert.run(
        r.return_id, storeId, r.posting_number || null, r.order_number || null,
        r.return_number || null, r.product?.sku ?? null, r.product?.offer_id || null,
        r.product?.name || null, r.product?.price ?? null, r.product?.currency || null,
        st.state || null, st.state_name || null, st.group_state || null,
        st.money_return_state_name || null, r.created_at || null, now
      );
    }
    // 按 posting 聚合生效退货:取最新 created_at 的 state、最早 created_at 为 return_at
    const byPosting = new Map();
    for (const r of list) {
      if (!r.posting_number || !isActiveReturn(r)) continue;
      const ca = r.created_at || '';
      const cur = byPosting.get(r.posting_number);
      if (!cur) {
        byPosting.set(r.posting_number, { state: r.state || {}, latestAt: ca, earliestAt: ca });
      } else {
        if (ca > cur.latestAt) { cur.latestAt = ca; cur.state = r.state || {}; }
        if (ca && (!cur.earliestAt || ca < cur.earliestAt)) cur.earliestAt = ca;
      }
    }
    const mark = db.prepare(`
      UPDATE op_package SET is_returned = 1, return_state = ?, return_state_name = ?,
        return_at = ?, gmt_modified = ?,
        operate_status = CASE WHEN operate_status IN ('signed','settled','delivering') THEN 'returned' ELSE operate_status END
      WHERE store_id = ? AND logistics_no = ?
    `);
    let marked = 0;
    for (const [posting, agg] of byPosting) {
      marked += mark.run(
        agg.state.state || null, agg.state.state_name || null,
        agg.earliestAt || null, now, storeId, posting
      ).changes;
    }
    // 重置:本店铺已标记但当前无生效退货的包裹(退货被驳回/撤销)→ 按 delivered_at/应计回退状态
    const activePostings = [...byPosting.keys()];
    const notIn = activePostings.length
      ? `AND logistics_no NOT IN (${activePostings.map(() => '?').join(',')})` : '';
    const reset = db.prepare(`
      UPDATE op_package SET is_returned = 0, return_state = NULL, return_state_name = NULL,
        return_at = NULL,
        operate_status = CASE
          WHEN operate_status = 'returned' AND delivered_at IS NOT NULL
               AND ${settledAccrualExistsSql('op_package.id')} THEN 'settled'
          WHEN operate_status = 'returned' AND delivered_at IS NOT NULL THEN 'signed'
          WHEN operate_status = 'returned' THEN 'delivering'
          ELSE operate_status END,
        gmt_modified = ?
      WHERE is_returned = 1 AND store_id = ? ${notIn}
    `);
    const resetR = reset.run(now, storeId, ...activePostings);
    return { returns: list.length, marked, reset: resetR.changes };
  });
}

// ── 列表查询 ─────────────────────────────────────────────────

/** Tab 计数(页面页签)
 *  新流程(2026-11):状态机扩展为 待采购/待入库/待打单/待发运/交运中/集运中/已签收/已成功/已取消/已退货,
 *    delivered_at/is_returned/应计 的拆分已固化到 operate_status 独立状态值,无需运行时 CASE。
 *  新增 all:全部订单(含 ignored 搁置)
 */
function tabCounts() {
  const rows = db
    .prepare(
      `SELECT operate_status AS bucket, COUNT(*) AS n
       FROM op_package WHERE is_ignored = 0
       GROUP BY bucket`
    )
    .all();
  const map = Object.fromEntries(rows.map((r) => [r.bucket, r.n]));
  const ignored = db
    .prepare(`SELECT COUNT(*) AS n FROM op_package WHERE is_ignored = 1`)
    .get().n;
  const active = (map.wait_process || 0) + (map.wait_stock || 0) + (map.wait_stick || 0)
    + (map.wait_dispatch || 0) + (map.dispatching || 0) + (map.delivering || 0)
    + (map.signed || 0) + (map.settled || 0) + (map.returned || 0) + (map.cancelled || 0);
  return {
    all: active + ignored,
    waitProcess: map.wait_process || 0,
    waitStock: map.wait_stock || 0,
    waitStick: map.wait_stick || 0,
    waitDispatch: map.wait_dispatch || 0,
    dispatching: map.dispatching || 0,
    delivering: map.delivering || 0,
    signed: map.signed || 0,
    settled: map.settled || 0,
    returned: map.returned || 0,
    cancelled: map.cancelled || 0,
    ignored,
  };
}

const TAB_STATUS = {
  waitProcess: ['wait_process'],
  waitStock: ['wait_stock'],
  waitStick: ['wait_stick'],
  waitDispatch: ['wait_dispatch'],
  dispatching: ['dispatching'],
  delivering: ['delivering'],
  signed: ['signed'],
  settled: ['settled'],
  returned: ['returned'],
  cancelled: ['cancelled'],
  ignored: null, // is_ignored = 1
  all: null,     // 全部(含 ignored)
};

/**
 * 包裹分页列表(联订单+采购聚合)
 * filters: { tab, keyword, storeId, purchaseStatus, arrived, page, pageSize,
 *            globalKeyword, globalMode }
 *  - purchaseStatus: '' | 'none' | 'purchased' | 'multi' | 'other-platform'(采购筛选)
 *  - arrived: '' | '0' | '1'(到货筛选,仅提示标记)
 *  - globalKeyword: 全局搜索关键词(跨所有状态,忽略 tab;妙手 appPackageTab=isolation 等价)
 *  - globalMode: 'ss' 模糊(LIKE,默认) | 'eq' 精确(全值)
 *    匹配字段: 订单号(posting_number,即Ozon运单号)/包裹号/平台SKU(offer_id)/SKU/
 *             采购单号/采购物流单号/OGL集运仓快递单号(发运级,含旧字段兜底)
 */
function buildPackageWhere(filters = {}) {
  const where = [];
  const params = [];

  const globalKw = filters.globalKeyword ? String(filters.globalKeyword).trim() : '';
  const globalMode = filters.globalMode === 'eq' ? 'eq' : 'ss';

  if (globalKw) {
    // ── 全局搜索:忽略 tab,跨所有状态(含搁置)检索 7 类单号字段 ──
    where.push('1 = 1');
    const op = globalMode === 'eq' ? '= ?' : 'LIKE ?';
    const val = globalMode === 'eq' ? globalKw : `%${globalKw}%`;
    // OGL 集运仓快递单号匹配(2026-11-06):单号存发运级 op_carriage_history.tracking_number,
    // 多容器逗号分隔;eq 模式按"成员精确"匹配(首尾补逗号),ss 模式子串匹配。
    const oglEq = globalMode === 'eq';
    const oglVal = oglEq ? `%,${globalKw},%` : `%${globalKw}%`;
    const oglOpCh = oglEq ? `(',' || ch.tracking_number || ',') LIKE ?` : 'ch.tracking_number LIKE ?';
    where.push(`(
      o.posting_number ${op}
      OR p.package_no ${op}
      OR p.logistics_no ${op}
      OR EXISTS (SELECT 1 FROM op_ozon_order_item oi
                 WHERE oi.ozon_order_id = o.id
                   AND (oi.offer_id ${op} OR CAST(oi.sku AS TEXT) ${op}))
      OR EXISTS (SELECT 1 FROM op_purchase_order po
                 JOIN op_purchase_link pl ON pl.purchase_order_id = po.id
                 WHERE pl.package_id = p.id
                   AND (po.purchase_sn ${op} OR po.logistics_no ${op}))
      OR EXISTS (SELECT 1
                 FROM op_carriage_posting cp
                 JOIN op_carriage_history ch ON ch.carriage_id = cp.carriage_id
                 WHERE cp.removed_at IS NULL
                   AND (cp.package_id = p.id
                        OR (cp.store_id = o.store_id AND cp.posting_number = o.posting_number))
                   AND (${oglOpCh}))
    )`);
    // 2026-11-06:OGL 单号搜索只走发运级 op_carriage_history,不再兜底读旧字段
    // op_package.head_logistics_no(与徽标读取解耦);采购物流单号由 po.logistics_no 分支覆盖
    // 8 个占位符:posting_number/package_no/logistics_no/offer_id/sku/purchase_sn/po.logistics_no/OGL单号
    params.push(val, val, val, val, val, val, val, oglVal);
  } else {
    const tab = filters.tab || 'waitProcess';
    if (tab === 'ignored') {
      where.push('p.is_ignored = 1');
    } else if (tab === 'all') {
      // 全部:不加 is_ignored/operate_status 过滤,涵盖搁置与所有状态
      where.push('1 = 1');
    } else if (tab === 'returned') {
      // 已退货=妥投后买家退货退款(is_returned=1,来自 /v2/returns/rfbs/list;状态值已固化)
      where.push('p.is_ignored = 0');
      where.push("p.operate_status = 'returned'");
    } else if (tab === 'signed') {
      // 已签收=已妥投但应计不完整(缺国际配送67;代理费66非每单必收,状态值已固化拆分)
      where.push('p.is_ignored = 0');
      where.push("p.operate_status = 'signed'");
    } else if (tab === 'settled') {
      // 已成功=已妥投且应计完整(有国际配送67;代理费66非必收,状态值已固化拆分)
      where.push('p.is_ignored = 0');
      where.push("p.operate_status = 'settled'");
    } else if (tab === 'delivering') {
      // 集运中=已交运且在途
      where.push('p.is_ignored = 0');
      where.push("p.operate_status = 'delivering'");
    } else {
      where.push('p.is_ignored = 0');
      const sts = TAB_STATUS[tab] || TAB_STATUS.waitProcess;
      where.push(`p.operate_status IN (${sts.map(() => '?').join(',')})`);
      params.push(...sts);
    }
  }
  if (filters.storeId) {
    where.push('o.store_id = ?');
    params.push(filters.storeId);
  }
  if (filters.purchaseStatus === 'none') {
    where.push("p.purchase_status = 'none'");
  } else if (filters.purchaseStatus === 'purchased') {
    where.push("p.purchase_status != 'none'");
  } else if (filters.purchaseStatus === 'multi') {
    // 多条采购:关联 ≥2 个采购单(拼单场景,按 op_purchase_link 计数)
    where.push(`p.id IN (SELECT pl.package_id FROM op_purchase_link pl GROUP BY pl.package_id HAVING COUNT(*) >= 2)`);
  } else if (filters.purchaseStatus === 'other-platform') {
    // 其它采购平台:关联的采购单 platform='other'(存量手工单/电话微信下单等,2026-10-13)
    where.push(`p.id IN (
      SELECT pl.package_id FROM op_purchase_link pl
      JOIN op_purchase_order po ON po.id = pl.purchase_order_id
      WHERE po.platform = 'other'
    )`);
  }
  // 手工采购筛选(manual)已随手工单下线移除(2026-09-19):/purchase 路由已拒绝无单号提交,存量孤儿单已清理
  // 备注筛选(2026-09-15):has=有备注(本地或妙手同步的 note);none=无备注
  if (filters.noteFilter === 'has') {
    where.push(`p.note IS NOT NULL AND p.note != ''`);
  } else if (filters.noteFilter === 'none') {
    where.push(`(p.note IS NULL OR p.note = '')`);
  }
  // 标签筛选(2026-09-15):tags 逗号分隔存储,精确匹配单个标签
  // SQLite 无 FIND_IN_SET,用 (','||tags||',') LIKE '%,tag,%' 精确匹配避免子串误中
  // 妙手旗帜已并入 tags(2026-09-15 v3),统一走此筛选
  if (filters.tag) {
    where.push(`(',' || p.tags || ',') LIKE ?`);
    params.push(`%,${String(filters.tag).trim()},%`);
  }
  if (filters.arrived === '1') {
    where.push('p.arrived_at IS NOT NULL');
  } else if (filters.arrived === '0') {
    where.push('p.arrived_at IS NULL');
  }
  // 快速筛选(2026-10-17,仅待入库 tab 生效;2026-10-18 限定 waitStock,避免参数串到其它 tab):
  // 1) 采购下单超 N 小时未发货 / 2) 物流超 N 小时未揽收
  // 两个快捷筛选为"或"关系(2026-10-17 用户要求):命中任一条件即进入结果集;两者都未传时不过滤。
  // quickFilters 记录各自 SQL 片段,供 listPackages 单独计数(按钮展示命中数,2026-10-17)。
  const quickFilters = [];
  const isWaitStockTab = (filters.tab || 'waitProcess') === 'waitStock';
  if (isWaitStockTab && filters.purchaseUnshippedHours > 0) {
    const secs = (Number(filters.purchaseUnshippedHours) || 24) * 3600;
    quickFilters.push({
      key: 'purchaseUnshipped',
      sql: `p.id IN (
      SELECT pl.package_id FROM op_purchase_link pl
      JOIN op_purchase_order po ON po.id = pl.purchase_order_id
      WHERE po.send_at IS NULL
        AND po.status IN ('wait_pay', 'wait_send')
        AND COALESCE(po.pay_at, po.gmt_create) IS NOT NULL
        AND (unixepoch() - unixepoch(COALESCE(po.pay_at, po.gmt_create))) > ${secs}
    )`,
    });
  }
  if (isWaitStockTab && filters.logisticsStaleHours > 0) {
    const secs = (Number(filters.logisticsStaleHours) || 24) * 3600;
    quickFilters.push({
      key: 'logisticsStale',
      sql: `p.id IN (
      SELECT pl.package_id FROM op_purchase_link pl
      JOIN op_purchase_order po ON po.id = pl.purchase_order_id
      WHERE po.logistics_no IS NOT NULL
        AND (po.trace_json IS NULL OR po.trace_json = ''
             OR (po.trace_json NOT LIKE '%揽收%'
                 AND po.trace_json NOT LIKE '%揽件%'
                 AND po.trace_json NOT LIKE '%已取件%'
                 AND po.trace_json NOT LIKE '%已收取%'
                 AND po.trace_json NOT LIKE '%已收件%'
                 -- 2026-10-18 极兔等物流缺揽收节点,只有快件到达/离开等实际轨迹;有任意一条真实物流轨迹即视为已揽收
                 AND po.trace_json NOT LIKE '%快件%'
                 AND po.trace_json NOT LIKE '%包裹%'
                 AND po.trace_json NOT LIKE '%到达%'
                 AND po.trace_json NOT LIKE '%离开%'
                 AND po.trace_json NOT LIKE '%发往%'
                 AND po.trace_json NOT LIKE '%派送%'
                 AND po.trace_json NOT LIKE '%派件%'
                 AND po.trace_json NOT LIKE '%签收%'
                 AND po.trace_json NOT LIKE '%暂存%'
                 AND po.trace_json NOT LIKE '%已收入%'
                 AND po.trace_json NOT LIKE '%抵达%'))
        AND COALESCE(po.send_at, po.gmt_create) IS NOT NULL
        AND (unixepoch() - unixepoch(COALESCE(po.send_at, po.gmt_create))) > ${secs}
    )`,
    });
  }
  const quickCombined = quickFilters.length ? `(${quickFilters.map((q) => q.sql).join(' OR ')})` : '';
  if (quickCombined) {
    where.push(quickCombined);
  }
  // 取消发起者筛选(仅 cancelled tab 有意义):前端传 client/ozon/seller
  // 用 cancellation_type(英文枚举)精确匹配,比 cancellation_initiator(俄文)更稳定
  if (filters.cancelInitiator && ['client', 'ozon', 'seller'].includes(filters.cancelInitiator)) {
    where.push(`json_extract(o.cancellation_json, '$.cancellation_type') = ?`);
    params.push(filters.cancelInitiator);
  }
  if (filters.keyword) {
    const kw = `%${filters.keyword.trim()}%`;
    where.push(`(
      o.posting_number LIKE ? OR o.order_number LIKE ? OR p.package_no LIKE ?
      OR o.buyer_name LIKE ?
      OR EXISTS (SELECT 1 FROM op_purchase_order po JOIN op_purchase_link pl ON pl.purchase_order_id = po.id
                 WHERE pl.package_id = p.id AND (po.purchase_sn LIKE ? OR po.logistics_no LIKE ?))
      OR EXISTS (SELECT 1 FROM op_ozon_order_item oi WHERE oi.ozon_order_id = o.id
                 AND (oi.offer_id LIKE ? OR oi.title LIKE ?))
    )`);
    params.push(kw, kw, kw, kw, kw, kw, kw, kw);
  }

  return { where, params, globalSearch: !!globalKw, globalKeyword: globalKw, quickFilters, quickCombined };
}

/** 已用标签列表+计数(2026-09-15,tags 逗号分隔 → 拆分聚合,供筛选下拉)
 * 妙手旗帜已并入 tags(2026-09-15 v3),无需单独分组
 * 顺序(2026-09-15 v4):op_tag_order 自定义序优先(sort_no 升序),未设序的按 count desc/name 排后
 * 返回顺序 = 全局标签顺序(筛选下拉/选择面板/订单 chip 展示共用) */
function listPackageTags() {
  const rows = db
    .prepare(`SELECT tags FROM op_package WHERE tags IS NOT NULL AND tags != ''`)
    .all();
  const counter = new Map();
  for (const r of rows) {
    for (const t of String(r.tags).split(',').map((s) => s.trim()).filter(Boolean)) {
      counter.set(t, (counter.get(t) || 0) + 1);
    }
  }
  const orderMap = new Map(
    db.prepare(`SELECT tag_name, sort_no FROM op_tag_order`).all().map((r) => [r.tag_name, r.sort_no])
  );
  const ordered = [...counter.entries()]
    .map(([name, count]) => ({ name, count, sortNo: orderMap.has(name) ? orderMap.get(name) : null }))
    .sort((a, b) => {
      if (a.sortNo !== null && b.sortNo !== null) return a.sortNo - b.sortNo;
      if (a.sortNo !== null) return -1; // 有序的排前
      if (b.sortNo !== null) return 1;
      return b.count - a.count || a.name.localeCompare(b.name, 'zh'); // 未设序的按用量排后
    });
  return ordered.map(({ name, count }) => ({ name, count }));
}

/** 设置标签全局顺序(2026-09-15 v4):全量覆盖,数组索引即 sort_no
 * 顺序影响:筛选下拉/选择面板列表/订单 chip 展示(三者一致);计数排序仅对未设序标签生效 */
function setTagOrder(names) {
  const list = [...new Set((names || []).map((s) => String(s).trim()).filter(Boolean))];
  const now = new Date().toISOString();
  const insert = db.prepare(`INSERT INTO op_tag_order (tag_name, sort_no, gmt_create) VALUES (?, ?, ?)
    ON CONFLICT(tag_name) DO UPDATE SET sort_no = excluded.sort_no`);
  runInTx(() => {
    db.prepare(`DELETE FROM op_tag_order`).run();
    list.forEach((name, i) => insert.run(name, i, now));
  });
  return list.length;
}

// ── 列表排序(2026-09-20)──────────────────────────────────────
// sortBy 白名单:order=下单时间 | delivering=集运时间 | return=退货时间 | delivered=签收时间(妥投)
//   delivering 对应 o.delivering_date(国际物流商集运时间),适用除待处理/待打单/交运外的所有状态
//   发货前取消的单无集运时间(NULLS LAST 排最后);return=货件退回/销毁处理时间
//   delivered 对应 p.delivered_at(妥投时间),仅已签收/已成功 tab 用(100% 覆盖)
//   shipped 对应本地发运时间(2026-11 起 p.dispatched_at;历史数据已回填,兼容旧字段),交运 tab 用
const SORT_COLUMNS = {
  order: 'o.in_process_at',
  delivering: 'o.delivering_date',
  return: 'p.return_at',
  delivered: 'p.delivered_at',
  shipped: 'COALESCE(p.dispatched_at, p.waybill_printed_at)',
};

// ── OGL 集运仓快递单号:读时 join 派生(2026-11-06) ──
// 单号属于发运单(op_carriage_history.tracking_number,多容器时逗号分隔全量),
// 货件按"当前活跃发运关联"(op_carriage_posting.removed_at IS NULL)取最近一次加入的发运的单号:
// 后加进发运的货件自动带号、移出的自动失号,不再依赖打标签那一刻的回填时机。
// 2026-11-06:OGL 单号读取与 op_package.head_logistics_no/company 彻底解耦——
// 不再有包裹级兜底(该列 2026-08-29 创建时语义本是"国内物流(上家→我)"采购头程,
// 10-30 起被 OGL 打标签回填混写,已停写/清洗);徽标只信发运级 op_carriage_history。
// 代价:发运已取消但标签已实际使用的极少数在途货件(2 个)无发运历史行,不再显示徽标。
function attachCarriageOglTracking(pkgRows) {
  if (!pkgRows.length) return;
  const pkgIds = [...new Set(pkgRows.map((p) => p.id).filter(Boolean))];
  const postingKeys = [...new Set(pkgRows.map((p) => `${p.storeId}|${p.postingNumber}`))];
  const conds = [];
  const args = [];
  if (pkgIds.length) {
    conds.push(`cp.package_id IN (${pkgIds.map(() => '?').join(',')})`);
    args.push(...pkgIds);
  }
  if (postingKeys.length) {
    conds.push(`(cp.store_id || '|' || cp.posting_number) IN (${postingKeys.map(() => '?').join(',')})`);
    args.push(...postingKeys);
  }
  if (!conds.length) return;
  let links;
  try {
    // 2026-11-08:除派生 headLogisticsNo 外,额外返回该货件全部活跃发运关联
    // (carriageLinks),供前端同时展示多个发运单的运单号+快递单号(跨店大包实际发出 + Ozon 补登记)。
    links = db.prepare(
      `SELECT cp.package_id AS pid, cp.store_id || '|' || cp.posting_number AS pkey,
              cp.carriage_id AS carriageId, cp.source AS source,
              ch.status AS carriageStatus, ch.tracking_number AS tracking,
              cp.added_at AS addedAt
       FROM op_carriage_posting cp
       JOIN op_carriage_history ch ON ch.carriage_id = cp.carriage_id
       WHERE cp.removed_at IS NULL AND (${conds.join(' OR ')})
       ORDER BY cp.added_at ASC`
    ).all(...args);
  } catch {
    return; // 派生字段失败不影响列表主流程
  }
  const byPid = new Map();
  const byKey = new Map();
  const linksByPid = new Map();
  const linksByKey = new Map();
  const pushLink = (map, key, item) => {
    if (key == null) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  };
  for (const l of links) {
    const item = {
      carriageId: l.carriageId != null ? Number(l.carriageId) : null,
      source: l.source || null,
      carriageStatus: l.carriageStatus || null,
      trackingNumber: l.tracking || null,
      addedAt: l.addedAt || null,
    };
    // ASC 遍历后同键留最近一次 added_at 的发运(headLogisticsNo 兜底)
    if (l.pid != null && l.tracking) {
      byPid.set(l.pid, l.tracking);
      pushLink(linksByPid, l.pid, item);
    }
    if (l.pkey && l.tracking) {
      byKey.set(l.pkey, l.tracking);
      pushLink(linksByKey, l.pkey, item);
    }
  }
  for (const p of pkgRows) {
    // 已随跨店大包发出(实际交运)的货件:优先显示实际发出大包的发运单号。
    // 补登记发运单(source='ozon')的单号仅供 Ozon 侧闭环,不代表货件真实物理物流,
    // 若取"最近加入"会显示补登记单号,误导用户查不到轨迹(2026-11-08)。
    const shippedTracking = p.crossStoreShipped?.trackingNumber;
    const key = `${p.storeId}|${p.postingNumber}`;
    const tracking = shippedTracking || byPid.get(p.id) || byKey.get(key);
    p.headLogisticsNo = tracking || null;
    p.headLogisticsCompany = tracking ? '圆通速递' : null;
    // 全部活跃发运关联(去重:同一行可能同时命中 package_id 与 store|posting 两条条件)
    const seen = new Set();
    const allLinks = [];
    for (const item of [...(linksByPid.get(p.id) || []), ...(linksByKey.get(key) || [])]) {
      const dk = `${item.carriageId}|${item.source}|${item.carriageStatus}|${item.trackingNumber}|${item.addedAt}`;
      if (seen.has(dk)) continue;
      seen.add(dk);
      allLinks.push(item);
    }
    p.carriageLinks = allLinks;
  }
}

// ── 订单列表附加面单条码(2026-11-11):op_posting_barcode 按 store|posting 批量 join ──
// 供订单列表货件号下方展示 posting_barcode + 复制(扫描打单条码)。读时派生,失败不影响主流程。
function attachPostingBarcodes(pkgRows) {
  if (!pkgRows.length) return;
  const keys = [...new Set(pkgRows.map((p) => `${p.storeId}|${p.postingNumber}`))];
  let rows;
  try {
    rows = db.prepare(
      `SELECT store_id || '|' || posting_number AS pkey, lower_barcode
       FROM op_posting_barcode
       WHERE (store_id || '|' || posting_number) IN (${keys.map(() => '?').join(',')})
         AND lower_barcode IS NOT NULL`
    ).all(...keys);
  } catch {
    return;
  }
  const byKey = new Map();
  for (const r of rows) byKey.set(r.pkey, r.lower_barcode);
  for (const p of pkgRows) {
    p.barcode = byKey.get(`${p.storeId}|${p.postingNumber}`) || null;
  }
}

// ── 货件包装照片(2026-11-11):op_package_photo 按 package_id 批量 join,详情页展示 ──
function attachPackagePhotos(pkgRows) {
  if (!pkgRows.length) return;
  const ids = [...new Set(pkgRows.map((p) => p.id).filter((v) => v != null))];
  if (!ids.length) return;
  let rows;
  try {
    rows = db.prepare(
      `SELECT package_id AS pid, id, photo_url, uploaded_at
       FROM op_package_photo
       WHERE package_id IN (${ids.map(() => '?').join(',')})
       ORDER BY uploaded_at DESC, id DESC`
    ).all(...ids);
  } catch {
    return;
  }
  const byPid = new Map();
  for (const r of rows) {
    if (!byPid.has(r.pid)) byPid.set(r.pid, []);
    byPid.get(r.pid).push({ id: r.id, photoUrl: r.photo_url, uploadedAt: r.uploaded_at });
  }
  for (const p of pkgRows) {
    p.photos = byPid.get(p.id) || [];
  }
}

// ── 跨店大包已发出识别:读时 join 派生(2026-11-07) ──
// 货件"已随跨店大包发出" ⟺ op_carriage_posting 存在 source='manual' 的活跃行,
// 且所属发运单(op_carriage_history.status)为 received/delivered/closed(已发出)
// 或 formed(已形成,用户已补记视为"已随大包创建发运",2026-11-08)。
// 该标记用于:
//   - 订单处理列表:显示"已随 xxx 大包发出"、隐藏发货倒计时(实际已交运)
//   - 发运单货件列表:ozon 行标注"已随大包发出(Ozon 补登记)",manual 行标注"已随本发运单发出"
function attachCrossStoreShippedFlags(pkgRows) {
  if (!pkgRows.length) return;
  const postingKeys = [...new Set(pkgRows.map((p) => `${p.storeId}|${p.postingNumber}`))];
  if (!postingKeys.length) return;
  let rows;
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
       WHERE cp.source = 'manual'
         AND cp.removed_at IS NULL
         AND ch.status IN ('received', 'delivered', 'closed', 'formed')
         AND (cp.store_id || '|' || cp.posting_number) IN (${postingKeys.map(() => '?').join(',')})
       ORDER BY cp.added_at DESC`
    ).all(...postingKeys);
  } catch {
    return; // 派生字段失败不影响列表主流程
  }
  const byKey = new Map();
  for (const r of rows) {
    // DESC 遍历后同键留最近一次加入的发运单
    if (!byKey.has(r.pkey)) {
      byKey.set(r.pkey, {
        carriageId: Number(r.carriageId),
        carriageStatus: r.carriageStatus || null,
        trackingNumber: r.tracking || null,
        addedAt: r.added_at || null,
      });
    }
  }
  for (const p of pkgRows) {
    p.crossStoreShipped = byKey.get(`${p.storeId}|${p.postingNumber}`) || null;
  }
}

function listPackages(filters = {}) {
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(filters.pageSize) || 20));
  const { where, params, globalSearch, globalKeyword, quickFilters = [], quickCombined = '' } = buildPackageWhere(filters);

  // 排序键白名单防注入;到达/退货时间为 NULL 的(发货前取消/无退货)排最后;p.id 兜底保证稳定
  const sortCol = SORT_COLUMNS[filters.sortBy] || SORT_COLUMNS.order;
  const sortDir = String(filters.sortOrder).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const nulls = filters.sortBy in SORT_COLUMNS && filters.sortBy !== 'order' ? ' NULLS LAST' : '';
  const orderBy = `${sortCol} ${sortDir}${nulls}, p.id DESC`;

  const total = db
    .prepare(
      `SELECT COUNT(*) AS n FROM op_package p JOIN op_ozon_order o ON o.id = p.ozon_order_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`
    )
    .get(...params).n;

  // 快捷筛选各自命中数(2026-10-17):按钮上展示"采购超24h未发货(N)"/"物流超24h未揽收(N)"
  // 快速筛选 SQL 无占位参数,baseWhere 去掉合并片段后复用同一组 params 即可。
  const quickCounts = {};
  if (quickFilters.length) {
    const baseWhere = quickCombined ? where.filter((w) => w !== quickCombined) : where;
    for (const q of quickFilters) {
      const w = baseWhere.concat(q.sql);
      quickCounts[q.key] = db
        .prepare(
          `SELECT COUNT(*) AS n FROM op_package p JOIN op_ozon_order o ON o.id = p.ozon_order_id WHERE ${w.join(' AND ')}`
        )
        .get(...params).n;
    }
  }

  const rows = db
    .prepare(
      `SELECT p.*, o.posting_number, o.order_number, o.order_id AS ozon_api_order_id, o.parent_posting_number,
              o.status AS ozon_status, o.substatus, o.in_process_at, o.shipment_date, o.delivering_date,
              o.order_amount, o.buyer_name, o.buyer_city, o.delivery_method_name, o.warehouse_name, o.store_id,
              o.tpl_integration_type,
              o.cancellation_json,
              EXISTS(SELECT 1 FROM op_ozon_order c WHERE c.store_id = o.store_id AND c.parent_posting_number = o.posting_number) AS has_children
       FROM op_package p
       JOIN op_ozon_order o ON o.id = p.ozon_order_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, (page - 1) * pageSize);

  // 批量取采购关联(供前端列表显示 + 补全采购订单信息批量操作)
  const pkgRows = rows.map(rowToPackage);
  if (pkgRows.length) {
    const allLinks = getPurchasesByPackageIds(pkgRows.map((p) => p.id)).links;
    const linksByPkg = new Map();
    for (const l of allLinks) {
      if (!linksByPkg.has(l.packageId)) linksByPkg.set(l.packageId, []);
      linksByPkg.get(l.packageId).push(l);
    }
    for (const p of pkgRows) p.purchaseLinks = linksByPkg.get(p.id) || [];
    // 跨店大包已发出:按"货件→已完成大包"读时 join 派生(2026-11-07)
    // 需先于 attachCarriageOglTracking:OGL 徽标要优先显示实际发出大包的单号(2026-11-08)
    attachCrossStoreShippedFlags(pkgRows);
    // OGL 集运仓快递单号:按"货件→发运"读时 join 派生(2026-11-06)
    attachCarriageOglTracking(pkgRows);
    // 面单条码:op_posting_barcode 读时派生(2026-11-11),货件号下方展示+复制
    attachPostingBarcodes(pkgRows);
    // 货件包装照片:op_package_photo 读时派生(2026-11-11,拍照发运),列表显示已拍张数
    attachPackagePhotos(pkgRows);
  }
  return {
    total,
    page,
    pageSize,
    globalSearch,   // 前端据此显示"全局搜索"提示条
    globalKeyword,
    quickCounts,    // 快捷筛选各自命中数(2026-10-17,按钮展示用)
    packages: pkgRows,
  };
}

/**
 * 聚合统计(按当前 Tab+筛选的全集,不分页)
 *  返回精简字段行(供 /summary 路由业务层循环 computeProfit 用),含截断信息
 *  LIMIT 20000 防极端场景阻塞 event loop
 */
function aggregatePackages(filters = {}) {
  const { where, params } = buildPackageWhere(filters);
  const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const total = db
    .prepare(
      `SELECT COUNT(*) AS n FROM op_package p JOIN op_ozon_order o ON o.id = p.ozon_order_id ${whereClause}`
    )
    .get(...params).n;

  const AGG_LIMIT = 20000;
  const rows = db
    .prepare(
      `SELECT p.id, p.operate_status, p.purchase_status, p.delivered_at, p.is_ignored, p.is_returned,
              p.total_purchase_amount, p.accrual_total, p.accrual_sale_total,
              o.order_amount, o.store_id,
              json_extract(o.cancellation_json, '$.cancellation_type') AS cancellation_type,
              json_extract(o.cancellation_json, '$.cancel_reason_id') AS cancel_reason_id
       FROM op_package p
       JOIN op_ozon_order o ON o.id = p.ozon_order_id
       ${whereClause}
       ORDER BY p.id
       LIMIT ?`
    )
    .all(...params, AGG_LIMIT);

  const packages = rows.map((r) => ({
    id: r.id,
    operateStatus: r.operate_status,
    purchaseStatus: r.purchase_status,
    deliveredAt: r.delivered_at,
    isIgnored: !!r.is_ignored,
    isReturned: !!r.is_returned,
    orderAmount: Number(r.order_amount) || 0,
    totalPurchaseAmount: Number(r.total_purchase_amount) || 0,
    accrualTotal: r.accrual_total != null ? Number(r.accrual_total) : null,
    accrualSaleTotal: r.accrual_sale_total != null ? Number(r.accrual_sale_total) : null,
    cancellationType: r.cancellation_type || null,   // 'client'|'ozon'|'seller'(取消细分统计用)
    cancelReasonId: r.cancel_reason_id != null ? Number(r.cancel_reason_id) : null, // 992/994=Ozon质检单
  }));

  return {
    packages,
    total,
    truncated: total > AGG_LIMIT,
    truncatedAt: total > AGG_LIMIT ? AGG_LIMIT : null,
  };
}

// 店铺名:store_id → stores.json name(sync 服务注入,避免 DAO 依赖 config)
let _storeNameMap = new Map();
export function setStoreNameMap(map) {
  _storeNameMap = map || new Map();
}

function rowToPackage(r) {
  // 解析 cancellation_json → 结构化字段(便于前端列表展示取消原因)
  // cancellation 对象含:cancellation_type(client/ozon/seller) / cancellation_initiator(俄文)
  //   / cancel_reason_id / cancel_reason / cancelled_after_ship / affect_cancellation_rating
  let cancellation = null;
  if (r.cancellation_json) {
    try { cancellation = JSON.parse(r.cancellation_json); } catch { /* 兼容脏数据 */ }
  }
  return {
    id: r.id,
    packageNo: r.package_no,
    storeId: r.store_id,
    storeName: _storeNameMap.get(r.store_id) || r.store_id,
    postingNumber: r.posting_number,
    orderNumber: r.order_number,
    parentId: r.parent_posting_number,
    hasChildren: !!r.has_children, // 拆单母件(有子件指向它);与 parentId 组合展示「母件/子件」徽标
    // ★ 本地订单 id(p.ozon_order_id 外键,产品行查询键;注意不是 o.order_id 的 Ozon API 数字 id)
    ozonOrderId: r.ozon_order_id,
    ozonApiOrderId: r.ozon_api_order_id,
    ozonStatus: r.ozon_status,
    substatus: r.substatus,
    operateStatus: r.operate_status,
    purchaseStatus: r.purchase_status,
    isShipped: !!r.is_shipped,
    shippedAt: r.shipped_at,               // Ozon 状态联动写入(在途/妥投时=集运时间或同步时刻)
    isIgnored: !!r.is_ignored,
    inProcessAt: r.in_process_at,
    deliveringDate: r.delivering_date, // 集运时间(国际物流商集运,在途/妥投/在途取消单有值)
    shipmentDate: r.shipment_date,
    lastDeliveryAt: r.last_delivery_at,
    deliveredAt: r.delivered_at,
    orderAmount: r.order_amount,
    buyerName: r.buyer_name,
    buyerCity: r.buyer_city,
    deliveryMethod: r.delivery_method_name,
    tplIntegrationType: r.tpl_integration_type || null,
    warehouse: r.warehouse_name,
    logisticsNo: r.logistics_no,
    // OGL 单号不再读 op_package.head_logistics_no/company(2026-11-06),
    // 一律由 attachCarriageOglTracking 从发运级 op_carriage_history 派生
    arrivedAt: r.arrived_at,
    totalPurchaseAmount: r.total_purchase_amount,
    accrualTotal: r.accrual_total != null ? Number(r.accrual_total) : null,
    accrualSaleTotal: r.accrual_sale_total != null ? Number(r.accrual_sale_total) : null,
    accrualSyncedAt: r.accrual_synced_at,
    // 从妙手同步过来的重量/妙手口径采购金额/同步时间(冗余列,与本地体系并存)
    weight: r.weight != null ? Number(r.weight) : null,
    msPurchaseAmount: r.ms_purchase_amount != null ? Number(r.ms_purchase_amount) : null,
    msSyncedAt: r.ms_synced_at,
    // ─ rFBS 退货标记(/v2/returns/rfbs/list 同步回写) ─
    isReturned: !!r.is_returned,
    returnState: r.return_state,
    returnStateName: r.return_state_name,
    returnAt: r.return_at,
    waybillPrintedAt: r.waybill_printed_at,  // 打单时间(本地操作链路记录)
    stockedAt: r.stocked_at,              // 入库时间(本地操作链路记录)
    dispatchedAt: r.dispatched_at,        // 发运时间(本地操作链路记录)
    note: r.note,
    // ─ 本地标签(逗号分隔 → 数组)+ 妙手旗帜备注(同步展示,2026-09-15) ─
    tags: r.tags ? String(r.tags).split(',').map((t) => t.trim()).filter(Boolean) : [],
    msFlagRemarks: r.ms_flag_remarks,
    // ─ 取消细分状态(cancellation_json 解析,仅 cancelled 状态订单有) ─
    cancellation,
    cancellationType: cancellation?.cancellation_type || null,        // 'client' | 'ozon' | 'seller'
    cancellationInitiator: cancellation?.cancellation_initiator || null, // 俄文发起者
    cancelReasonId: cancellation?.cancel_reason_id || null,
    cancelReason: cancellation?.cancel_reason || null,                 // 俄文原因描述
    cancelledAfterShip: cancellation?.cancelled_after_ship ?? null,
    affectCancellationRating: cancellation?.affect_cancellation_rating ?? null,
  };
}

/** 批量取产品行(按订单 id 列表)
 *  LEFT JOIN product_data_cache(现有商品缓存,OPI /v3/product/info 同步)
 *  取 Ozon CDN 直链图片:primary_image[0] 优先,images[0] 兜底(均为 ir-20.ozonstatic.cn 直链)
 *  输出层统一重写为本地图床 URL(2026-10 图片本地化),未配置图床时透传原 URL
 */
function getItemsByOrderIds(orderIds) {
  if (!orderIds.length) return [];
  const ph = orderIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT oi.*,
              COALESCE(
                json_extract(p.data, '$.primary_image[0]'),
                json_extract(p.data, '$.images[0]')
              ) AS pic_url,
              json_extract(p.data, '$.name') AS cached_name,
              p.custom_weight_g AS custom_weight_g,
              p.custom_alias AS custom_alias,
              json_extract(pac.attributes_data, '$.weight') AS ozon_weight_g
       FROM op_ozon_order_item oi
       LEFT JOIN product_data_cache p ON p.sku = CAST(oi.sku AS TEXT)
       LEFT JOIN product_attributes_cache pac ON pac.sku = CAST(oi.sku AS TEXT)
       WHERE oi.ozon_order_id IN (${ph})
       ORDER BY oi.id`
    )
    .all(...orderIds);
  return rows.map((r) => ({
    id: r.id,
    ozonOrderId: r.ozon_order_id,
    sku: r.sku,
    offerId: r.offer_id,
    title: r.cached_name || r.title,
    quantity: r.quantity,
    price: r.price,
    picUrl: imageCacheUrlFor(r.pic_url),
    pdpUrl: r.sku ? `https://ozon.ru/context/detail/id/${r.sku}` : null,
    purchaseAmount: r.purchase_amount,
    purchaseNum: r.purchase_num,
    // 本系统维护重量/Ozon后台重量(2026-11):订单处理详情页按 SKU 设置本系统重量时展示
    customWeightG: r.custom_weight_g != null ? Number(r.custom_weight_g) : null,
    // 本系统商品别名(2026-11-16):订单详情设置,通知/展示用
    customAlias: r.custom_alias || null,
    ozonWeightG: r.ozon_weight_g != null ? Number(r.ozon_weight_g) : null,
  }));
}

/** 找出某店铺订单产品行中未命中商品缓存的 SKU(同步服务回源用) */
function findUncachedSkus(storeId) {
  return db
    .prepare(
      `SELECT DISTINCT oi.sku FROM op_ozon_order_item oi
       JOIN op_ozon_order o ON o.id = oi.ozon_order_id
       WHERE o.store_id = ? AND oi.sku IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM product_data_cache p WHERE p.sku = CAST(oi.sku AS TEXT))`
    )
    .all(storeId)
    .map((r) => Number(r.sku))
    .filter((n) => Number.isInteger(n) && n > 0);
}

/** 解析采购单一单多包裹快递单号(2026-11-08)
 *  packages_json 为 [{company, trackingNo}];缺失/非法时降级为单个主单号(兼容旧数据) */
function parsePoPackages(packagesJson, mainNo, mainCompany) {
  if (packagesJson) {
    try {
      const arr = JSON.parse(packagesJson);
      if (Array.isArray(arr) && arr.length) {
        return arr
          .filter((p) => p && p.trackingNo)
          .map((p) => ({ company: p.company || '', trackingNo: String(p.trackingNo) }));
      }
    } catch { /* 非法 JSON 降级为单主单号 */ }
  }
  return mainNo ? [{ company: mainCompany || '', trackingNo: String(mainNo) }] : [];
}

/** 批量取采购关联+采购单(按包裹 id 列表) */
function getPurchasesByPackageIds(packageIds) {
  if (!packageIds.length) return { links: [], purchases: [] };
  const ph = packageIds.map(() => '?').join(',');
  const links = db
    .prepare(
      `SELECT pl.*, po.purchase_sn, po.platform, po.status AS po_status, po.payment_amount,
              po.seller_name, po.buyer_account, po.buyer_user_id, po.logistics_company AS po_logistics_company,
              po.logistics_no AS po_logistics_no, po.packages_json AS po_packages_json, po.link_status, po.items_json AS po_items_json,
              po.last_trace_at AS po_last_trace_at, po.last_trace_desc AS po_last_trace_desc, po.trace_json AS po_trace_json,
              po.pay_at AS po_pay_at, po.gmt_create AS po_gmt_create, po.send_at AS po_send_at
       FROM op_purchase_link pl
       JOIN op_purchase_order po ON po.id = pl.purchase_order_id
       WHERE pl.package_id IN (${ph})`
    )
    .all(...packageIds);
  return {
    links: links.map((l) => {
      // 解析采购单商品图/规格/数量(订单处理页"补全采购订单信息"写入)
      // thumbUrl 输出层重写为本地图床 URL(2026-10 图片本地化),未配置图床时透传
      let items = [];
      if (l.po_items_json) {
        try {
          items = (JSON.parse(l.po_items_json) || []).map((it) => ({
            ...it,
            thumbUrl: imageCacheUrlFor(it.thumbUrl),
          }));
        } catch { items = []; }
      }
      return {
        id: l.id,
        purchaseOrderId: l.purchase_order_id,
        packageId: l.package_id,
        ozonOrderItemId: l.ozon_order_item_id,
        allocatedAmount: l.allocated_amount,
        quantity: l.quantity,
        allocMode: l.alloc_mode || 'manual',
        purchaseSn: l.purchase_sn,
        platform: l.platform,
        poStatus: l.po_status,
        paymentAmount: l.payment_amount,
        sellerName: l.seller_name,
        buyerAccount: l.buyer_account,
        buyerUserId: l.buyer_user_id,
        poLogisticsCompany: l.po_logistics_company,
        poLogisticsNo: l.po_logistics_no,
        // 一单多包裹全部快递单号(2026-11-08):[{company, trackingNo}],主单号在 poLogisticsNo
        poPackages: parsePoPackages(l.po_packages_json, l.po_logistics_no, l.po_logistics_company),
        poPayAt: l.po_pay_at,
        poGmtCreate: l.po_gmt_create,
        poSendAt: l.po_send_at,
        lastTraceAt: l.po_last_trace_at,
        lastTraceDesc: l.po_last_trace_desc,
        traceJson: l.po_trace_json,
        linkStatus: l.link_status,
        items,
      };
    }),
    purchases: [],
  };
}

/**
 * 列出所有商品信息不完整(items_json 为空 或 不含 thumbUrl)的采购单,供前端"补全采购订单信息"批量搜索
 * 范围:所有平台(不限拼多多),前端按平台分派到对应插件搜索函数
 * 排除:手工单(purchase_sn IS NULL,无单号无法搜索);已补全(items_json 含 thumbUrl)的跳过
 * 注:妙手回填的 items_json 格式为 {title,price,num}(无图),仍需补全;只有含 thumbUrl 的才算真正补全
 * @param {string} [platform]  可选,按平台过滤(如 'yangkeduo')
 * @returns {Array<{id, purchaseSn, platform, status}>}
 */
/** 批量查包裹重量(g,用于国际配送费公式 3.37 + 0.0281 × weight_g)
 *  优先级(从高到低):
 *    1) 打单重量(op_package.weight,扫描打单录入/妙手同步写入,同一概念同一字段)
 *    2) 妙手称重(miaoshou_package.weighing_weight,by posting_number,ms-to-local 未同步过的兜底)
 *    3) 系统自定义重量(product_data_cache.custom_weight_g,按 quantity 加权)
 *    4) Ozon 后台同步重量(product_attributes_cache.attributes_data.weight,按 quantity 加权)
 *  返回 Map<packageId, { weightG, source: 'ship'|'miaoshou'|'system'|'ozon' }>
 *  无重量数据的包裹不入 Map(让 computeProfit 走兜底分支)
 */
function getWeightsByPackageIds(packageIds) {
  if (!packageIds || !packageIds.length) return new Map();
  const ph = packageIds.map(() => '?').join(',');
  // 重量来源(优先级从高到低):
  //   1. 打单重量(op_package.weight,扫描打单/妙手同步共用) → source='ship'
  //   2. 妙手称重(miaoshou_package.weighing_weight) → source='miaoshou'
  //   3. 系统自定义重量(product_data_cache.custom_weight_g) → source='system'
  //   4. Ozon 后台同步重量(product_attributes_cache.attributes_data.weight,按 quantity 加权) → source='ozon'
  // 注:原实现误用 ozon_cache_index.weight_g(采集表,商品列表不写此字段),实际重量在 product_attributes_cache
  const rows = db
    .prepare(
      `SELECT p.id AS packageId,
              p.weight AS pkgWeight,
              mp.weighing_weight AS msWeight,
              (SELECT SUM(oi.quantity * CAST(pdc.custom_weight_g AS REAL))
               FROM op_ozon_order_item oi
               LEFT JOIN product_data_cache pdc ON pdc.sku = CAST(oi.sku AS TEXT)
               WHERE oi.ozon_order_id = p.ozon_order_id
                 AND pdc.custom_weight_g IS NOT NULL) AS systemWeight,
              (SELECT SUM(oi.quantity * CAST(json_extract(a.attributes_data, '$.weight') AS REAL))
               FROM op_ozon_order_item oi
               LEFT JOIN product_attributes_cache a ON a.sku = CAST(oi.sku AS TEXT)
               WHERE oi.ozon_order_id = p.ozon_order_id
                 AND json_extract(a.attributes_data, '$.weight') IS NOT NULL) AS ozonWeight
         FROM op_package p
         LEFT JOIN miaoshou_package mp ON mp.posting_number = p.logistics_no
         WHERE p.id IN (${ph})`
    )
    .all(...packageIds);
  const out = new Map();
  for (const r of rows) {
    const ship = r.pkgWeight != null ? Number(r.pkgWeight) : null;
    const ms = r.msWeight != null ? Number(r.msWeight) : null;
    const sys = r.systemWeight != null && r.systemWeight > 0 ? Number(r.systemWeight) : null;
    const oz = r.ozonWeight != null && r.ozonWeight > 0 ? Number(r.ozonWeight) : null;
    // 独立重量字段(扫描打单页操作条展示:Ozon后台/本系统,未设置为 null)
    const extras = { systemWeightG: sys, ozonWeightG: oz };
    if (ship != null && ship > 0) {
      out.set(r.packageId, { weightG: ship, source: 'ship', ...extras });
    } else if (ms != null && ms > 0) {
      out.set(r.packageId, { weightG: ms, source: 'miaoshou', ...extras });
    } else if (sys != null) {
      out.set(r.packageId, { weightG: sys, source: 'system', ...extras });
    } else if (oz != null) {
      out.set(r.packageId, { weightG: oz, source: 'ozon', ...extras });
    }
    // 全部缺失 → 不入 Map,computeProfit 走 weightMissing 兜底
  }
  return out;
}

/** 消失检测候选(2026-10-06):本店在册、Ozon 状态非终态、cutoff(shipment_date)在指定窗口内的订单
 *  供 order-sync fast 轮检测"本轮 unfulfilled 列表中消失"的订单(取消/签收发现,webhook 漏推兜底);
 *  窗口与 unfulfilled 拉取窗口一致,在途超窗老单天然排除不会被反复误查 */
function findUnfulfilledCandidates(storeId, cutoffFrom, cutoffTo) {
  return db
    .prepare(
      `SELECT p.id AS packageId, o.posting_number AS postingNumber, o.status AS ozonStatus
       FROM op_package p
       JOIN op_ozon_order o ON o.id = p.ozon_order_id
       WHERE o.store_id = ?
         AND o.posting_number IS NOT NULL AND o.posting_number != ''
         AND o.status NOT IN ('cancelled', 'delivered')
         AND o.shipment_date IS NOT NULL AND o.shipment_date >= ? AND o.shipment_date <= ?`
    )
    .all(storeId, cutoffFrom, cutoffTo);
}

export function listPendingPurchases(platform) {
  const where = [
    `link_status = 'linked'`,
    `purchase_sn IS NOT NULL AND length(purchase_sn) > 0`,
    // 待补全条件(2026-10-27 扩展):items_json 不完整(缺图/缺 goodsId),或卖家名为空——
    // 手动录入(模式B)auto 补全只写商品图不落卖家名,补全按钮一并回填 seller_name
    `(items_json IS NULL OR length(items_json) = 0 OR items_json NOT LIKE '%thumbUrl%' OR items_json NOT LIKE '%goodsId%'
      OR items_json LIKE '%"goodsId":""%' OR items_json LIKE '%"goodsId":null%'
      OR seller_name IS NULL OR length(seller_name) = 0)`,
  ];
  const params = [];
  if (platform) { where.push(`platform = ?`); params.push(platform); }
  return db
    .prepare(
      `SELECT id, purchase_sn AS purchaseSn, platform, status
       FROM op_purchase_order
       WHERE ${where.join(' AND ')}
       ORDER BY gmt_modified DESC
       LIMIT 2000`
    )
    .all(...params);
}

/**
 * 补全采购订单商品信息(订单处理页"补全采购订单信息"按钮调用)
 * 前端调插件 searchPddOrder(orderSn) 拿到 {goods:[{goodsName,spec,price,number,thumbUrl}]}
 * 后端按 (platform, purchase_sn) 批量更新 op_purchase_order.items_json
 * 覆盖策略:有 thumbUrl 才覆盖(空值不动),避免清空已有数据
 */

/** 商品图 URL 防御归一化(2026-09-17):淘宝 mtop pic 曾出现 "https:img..."(缺//)与
 *  "//img..."(协议相对)畸形格式直落库,写入前统一修正;跨平台通用兜底
 *  2026-10-17:顺带去掉平台缩略图尺寸后缀(1688 .80x80.jpg → 原图),保证落库即原图 */
function normalizeThumbUrl(u) {
  let s = String(u || '').trim();
  if (!s) return s;
  if (s.startsWith('//')) return 'https:' + s;
  if (/^https?:[^/]/.test(s)) return s.replace(/^(https?):/, '$1://');
  s = s.replace(/^http:\/\//, 'https://');
  return stripImageSizeSuffix(s);
}

export function enrichPurchaseItems(items) {
  const now = nowIso();
  // 2026-10-27:搜索补全同时回填卖家名(手动录入/模式B auto 补全只写商品图,不落卖家名)。
  // seller_name 用 COALESCE 只填空值,不覆盖用户手动填写的卖家名;传 null 时列不变。
  // 2026-10-28:items_json 同样用 COALESCE——搜索仅返回卖家名(无商品图)时也能回填,且不覆盖已有商品图。
  const stmt = db.prepare(
    `UPDATE op_purchase_order
     SET items_json = COALESCE(?, items_json),
         seller_name = COALESCE(seller_name, ?),
         gmt_modified = ?
     WHERE platform = ? AND purchase_sn = ?`
  );
  let updated = 0;
  let skipped = 0;
  const errors = [];
  for (const it of items) {
    try {
      const platform = it.platform || 'yangkeduo'; // 默认拼多多
      const sn = it.purchaseSn;
      if (!sn) { skipped++; continue; }
      // 过滤出有 thumbUrl 的商品(没图的跳过,不覆盖已有数据)
      const goods = (Array.isArray(it.goods) ? it.goods : [])
        .filter((g) => g && g.thumbUrl)
        .map((g) => ({
          goodsName: g.goodsName || '',
          goodsId: g.goodsId || '', // 商品ID(1688 offerId/拼多多 goodsId/淘宝 itemId),拼详情页链接用
          // 2026-11-27:货源维护字段(1688 skuID/货号/下单快照),有则保留
          skuId: g.skuId || '',
          cargoNumber: g.cargoNumber || '',
          snapshotUrl: g.snapshotUrl || '',
          spec: g.spec || '',
          price: g.price,
          number: g.number || 1,
          thumbUrl: normalizeThumbUrl(g.thumbUrl),
        }));
      // goods 为空但有卖家名时仍回填(2026-10-28):仅更新 seller_name,items_json 由 COALESCE 保持原值
      if (!goods.length && !it.sellerName) { skipped++; continue; }
      const itemsJson = goods.length ? JSON.stringify(goods) : null;
      const res = stmt.run(itemsJson, it.sellerName || null, now, platform, sn);
      if (res.changes > 0) {
        updated++;
        // 图片预热(2026-10):补全后异步把采购主图下载到本地图床,首访即命中
        for (const g of goods) {
          if (g.thumbUrl) ensureImageCached(g.thumbUrl);
        }
      } else skipped++;
    } catch (e) {
      errors.push({ purchaseSn: it.purchaseSn, error: String(e.message || e) });
    }
  }
  return { updated, skipped, errors };
}

/** 包裹详情(产品行+采购关联+轨迹) */
function getPackageDetail(packageId) {
  const row = db
    .prepare(
      `SELECT p.*, o.posting_number, o.order_number, o.parent_posting_number, o.status AS ozon_status,
              o.substatus, o.in_process_at, o.shipment_date, o.delivering_date, o.order_amount,
              o.buyer_name, o.buyer_city, o.delivery_method_name, o.warehouse_name, o.store_id,
              o.tpl_integration_type,
              o.cancellation_json
       FROM op_package p JOIN op_ozon_order o ON o.id = p.ozon_order_id WHERE p.id = ?`
    )
    .get(packageId);
  if (!row) return null;
  const pkg = rowToPackage(row);
  // 货件包装照片(2026-11-11,拍照发运):详情页按包裹展示已上传照片
  attachPackagePhotos([pkg]);
  const items = getItemsByOrderIds([row.ozon_order_id]);
  const { links } = getPurchasesByPackageIds([packageId]);
  // 采购物流轨迹:从关联采购单的 trace_json 解析(2026-10-17,原 op_logistics_trace 表无数据导致详情页轨迹永远为空)
  // trace_json 格式 = [{acceptTime:"2026-09-03 13:48:36", remark:"..."}] 最新在前
  const traces = [];
  for (const l of links) {
    if (!l.traceJson) continue;
    let arr;
    try { arr = JSON.parse(l.traceJson); } catch { continue; }
    if (!Array.isArray(arr)) continue;
    for (const s of arr) {
      if (s && (s.acceptTime || s.remark)) {
        traces.push({
          trace_at: s.acceptTime || '',
          description: s.remark || '',
          logistics_no: l.poLogisticsNo || '',
          company: l.poLogisticsCompany || '',
        });
      }
    }
  }
  // 最新在前(acceptTime 为 "YYYY-MM-DD HH:mm:ss" 字符串,字典序即时间序)
  traces.sort((a, b) => String(b.trace_at).localeCompare(String(a.trace_at)));
  return { package: pkg, items, purchaseLinks: links, traces: traces.slice(0, 50) };
}

/** 按商品 SKU 匹配历史采购单(2026-10-28 未采购订单详情"最近采购参考";2026-10-29 由 offer_id 改为 SKU 精确匹配)
 * 语义:同一 Ozon 商品(SKU)在过去采购单中被采购过的记录,按采购时间倒序,最多 limit 条。
 * 匹配途径:op_purchase_link 行级关联(op_ozon_order_item.id)精确命中同 SKU 的历史采购单。
 * 背景:同 SKU 可能因改款/变体存在多个 offer_id(如 qx/qx-w/qxw),仅按 offer_id 会漏掉同款历史单。
 */
function getRecentPurchasesBySkus(skus, limit = 5) {
  const list = [...new Set((skus || []).map((v) => String(v || '').trim()).filter(Boolean))];
  if (!list.length) return [];
  const ph = list.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT po.id, po.platform, po.purchase_sn, po.seller_name, po.buyer_account,
              po.payment_amount, po.goods_amount, po.status AS po_status, po.pay_at, po.gmt_create,
              po.items_json,
              GROUP_CONCAT(oi.offer_id) AS matched_offers,
              GROUP_CONCAT(oi.title, '\u0001') AS matched_titles
       FROM op_purchase_link pl
       JOIN op_purchase_order po ON po.id = pl.purchase_order_id
       JOIN op_ozon_order_item oi ON oi.id = pl.ozon_order_item_id
       WHERE oi.sku IN (${ph})
       GROUP BY po.id
       ORDER BY COALESCE(po.pay_at, po.gmt_create) DESC, po.id DESC
       LIMIT ?`
    )
    .all(...list, limit);
  return rows.map((r) => {
    let items = [];
    if (r.items_json) {
      try { items = JSON.parse(r.items_json) || []; } catch { items = []; }
    }
    return {
      id: r.id,
      platform: r.platform,
      purchaseSn: r.purchase_sn,
      sellerName: r.seller_name,
      buyerAccount: r.buyer_account,
      paymentAmount: r.payment_amount,
      goodsAmount: r.goods_amount,
      poStatus: r.po_status,
      payAt: r.pay_at,
      gmtCreate: r.gmt_create,
      matchedOffers: [...new Set((r.matched_offers || '').split(',').filter(Boolean))],
      matchedTitles: [...new Set((r.matched_titles || '').split('\u0001').filter(Boolean))],
      items: items.map((it) => ({ ...it, thumbUrl: imageCacheUrlFor(it.thumbUrl) })),
    };
  });
}

// ── 采购录入 ─────────────────────────────────────────────────

/**
 * 重算 auto 模式关联的分摊金额(按 quantity 加权)
 * 用于:submitPurchase auto 模式插入新关联后、unlinkPurchase auto 模式删除关联后
 * 重新计算所有 auto 关联行的 allocated_amount,并刷新受影响的 package.total_purchase_amount 和 item.purchase_amount
 */
function reallocateAutoLinks(poId) {
  const links = db.prepare(
    `SELECT pl.id, pl.package_id, pl.ozon_order_item_id, pl.quantity
     FROM op_purchase_link pl
     WHERE pl.purchase_order_id = ? AND pl.alloc_mode = 'auto'`
  ).all(poId);
  if (!links.length) return;

  const po = db.prepare(`SELECT payment_amount FROM op_purchase_order WHERE id = ?`).get(poId);
  const payment = Number(po?.payment_amount) || 0;
  const sumQty = links.reduce((s, l) => s + (Number(l.quantity) || 0), 0);
  if (sumQty === 0) return;

  const affectedPackages = new Set();
  const affectedItems = new Set();
  const updLink = db.prepare(`UPDATE op_purchase_link SET allocated_amount = ? WHERE id = ?`);
  const now = nowIso();

  for (const l of links) {
    const qty = Number(l.quantity) || 0;
    const amount = Math.round((qty * payment / sumQty) * 100) / 100;
    updLink.run(amount, l.id);
    affectedPackages.add(l.package_id);
    if (l.ozon_order_item_id) affectedItems.add(l.ozon_order_item_id);
  }

  // 重算受影响包裹的 total_purchase_amount(从 SUM 所有关联行,而非增量)
  for (const pkgId of affectedPackages) {
    const agg = db.prepare(
      `SELECT COALESCE(SUM(allocated_amount), 0) AS total FROM op_purchase_link WHERE package_id = ?`
    ).get(pkgId);
    db.prepare(`UPDATE op_package SET total_purchase_amount = ?, gmt_modified = ? WHERE id = ?`)
      .run(Math.round(agg.total * 100) / 100, now, pkgId);
  }

  // 重算受影响产品行的 purchase_amount(从 SUM 所有关联行)
  for (const itemId of affectedItems) {
    const agg = db.prepare(
      `SELECT COALESCE(SUM(allocated_amount), 0) AS total FROM op_purchase_link WHERE ozon_order_item_id = ?`
    ).get(itemId);
    db.prepare(`UPDATE op_ozon_order_item SET purchase_amount = ?, gmt_modified = ? WHERE id = ?`)
      .run(Math.round(agg.total * 100) / 100, now, itemId);
  }
}

// ════════════════════════════════════════════════════════════════
// 回填本系统维护的采购价/重量(2026-09-19)
// 规则:product_data_cache.custom_purchase_price / custom_weight_g
//   为空时自动填充,已有值永不覆盖(手动维护优先)
//   采购价 ← 该 SKU 最新一笔有采购订单行的分摊单价(purchase_amount/quantity)
//   重量   ← 该 SKU 最新已称重"单SKU包裹"的单件重量(weight/包裹总数量)
// 触发: 提交采购 / 改分摊 / 扫描打单称重 后
// ════════════════════════════════════════════════════════════════
export function backfillProductCache(packageId) {
  // 包裹的全部商品 SKU
  const skus = db
    .prepare(
      `SELECT DISTINCT CAST(oi.sku AS TEXT) AS sku
       FROM op_ozon_order_item oi
       WHERE oi.ozon_order_id = (SELECT ozon_order_id FROM op_package WHERE id = ?)`
    )
    .all(packageId)
    .map((r) => r.sku)
    .filter(Boolean);
  if (!skus.length) return { purchaseFilled: 0, weightFilled: 0 };

  const LATEST_UNIT_PRICE = `
    SELECT oi.purchase_amount * 1.0 / oi.quantity AS unit_price
    FROM op_ozon_order_item oi
    JOIN op_ozon_order o ON o.id = oi.ozon_order_id
    WHERE CAST(oi.sku AS TEXT) = ? AND oi.purchase_amount > 0 AND oi.quantity > 0
    ORDER BY o.in_process_at DESC
    LIMIT 1`;
  const LATEST_UNIT_WEIGHT = `
    SELECT p.weight * 1.0 / (
      SELECT SUM(oi2.quantity) FROM op_ozon_order_item oi2
      WHERE oi2.ozon_order_id = p.ozon_order_id AND CAST(oi2.sku AS TEXT) = ?
    ) AS unit_weight
    FROM op_package p
    WHERE p.weight IS NOT NULL AND p.weight > 0
      AND (SELECT COUNT(DISTINCT oi3.sku) FROM op_ozon_order_item oi3
           WHERE oi3.ozon_order_id = p.ozon_order_id) = 1
      AND EXISTS (SELECT 1 FROM op_ozon_order_item oi4
                  WHERE oi4.ozon_order_id = p.ozon_order_id AND CAST(oi4.sku AS TEXT) = ?)
    ORDER BY p.id DESC
    LIMIT 1`;

  let purchaseFilled = 0;
  let weightFilled = 0;
  for (const sku of skus) {
    const price = db.prepare(LATEST_UNIT_PRICE).get(sku);
    if (price && price.unit_price != null) {
      const r = db
        .prepare(
          `UPDATE product_data_cache SET custom_purchase_price = ?, custom_purchase_price_at = datetime('now')
           WHERE sku = ? AND custom_purchase_price IS NULL`
        )
        .run(price.unit_price, sku);
      purchaseFilled += r.changes;
    }
    const weight = db.prepare(LATEST_UNIT_WEIGHT).get(sku, sku);
    if (weight && weight.unit_weight != null) {
      const r = db
        .prepare(
          `UPDATE product_data_cache SET custom_weight_g = ?
           WHERE sku = ? AND custom_weight_g IS NULL`
        )
        .run(Math.round(weight.unit_weight), sku);
      weightFilled += r.changes;
    }
  }
  return { purchaseFilled, weightFilled };
}

/**
 * 提交采购信息(模式B:金额+国内快递单号;模式A:上家单号,P2 实现自动补全)
 * items: [{ itemId, amount, quantity }]
 * allocMode: 'manual'=手动填金额, 'auto'=按数量自动分摊
 * 返回 { purchaseOrderId, packageId }
 */
function submitPurchase({
  packageId,
  platform = 'other',
  purchaseSn = null,
  buyerAccount = null,
  buyerUserId = null,
  sellerName = null,
  paymentAmount = 0,
  logisticsCompany = null,
  logisticsNo = null,
  sendAt = null,
  note = null,
  items = [],
  itemsJson = null, // 平台订单商品 JSON([{goodsName,spec,price,number,thumbUrl}]);有 thumbUrl 才写入
  allocMode = 'manual',
}) {
  const pkg = db.prepare(`SELECT * FROM op_package WHERE id = ?`).get(packageId);
  if (!pkg) throw new Error(`包裹不存在: ${packageId}`);
  // 已取消包裹允许提交采购(2026-09-19 需求:取消单利润=−采购,采购信息需可管理)
  if (pkg.is_ignored) throw new Error('包裹已搁置,请先恢复');

  const now = nowIso();
  const isAuto = allocMode === 'auto';
  // 有国内快递单号 → 采购单视为已发货(上家已发货);否则 wait_send
  const status = logisticsNo ? 'shipped' : 'wait_send';

  const poId = runInTx(() => {
    // 1) upsert 采购单(拼单场景:同采购单号复用,不新建)
    // ON CONFLICT(platform, purchase_sn) DO UPDATE:复用已存在采购单 id
    // payment_amount/goods_amount 用 CASE 保护:新值>0 才覆盖,避免拼单第二次提交时误清零
    // items_json 用 CASE 保护:新值含 thumbUrl 才覆盖(导入平台订单带图;手填无图不动已有)
    // purchase_channel 不在 UPDATE 列表,保留原值(模式A platform_order 不被覆盖成 manual)
    // sync_uuid 冲突时保留原值(跨机同步判重键,不随提交变化)
    // 边界:platform='other' + purchaseSn=null 时 SQLite NULL 不参与 UNIQUE,每次新建(符合手工单预期)
    // link_status 冲突时强制回 'linked'(2026-09-17 修复:删除关联后再重新保存,link 重建但
    // 状态不回写,仍为 unlinked——采购弹窗显示正常,但补全队列/单包裹物流同步等筛
    // link_status='linked' 的查询全部漏掉,对齐妙手同步 upsert 的同款处理)
    const poRes = db
      .prepare(
        `INSERT INTO op_purchase_order (purchase_sn, platform, purchase_channel, buyer_account, buyer_user_id, seller_name,
            payment_amount, goods_amount, status, pay_at, send_at, logistics_company, logistics_no, note, sync_uuid, gmt_create, gmt_modified, items_json)
           VALUES (?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(platform, purchase_sn) DO UPDATE SET
            buyer_account = COALESCE(excluded.buyer_account, op_purchase_order.buyer_account),
            buyer_user_id = COALESCE(excluded.buyer_user_id, op_purchase_order.buyer_user_id),
            seller_name = COALESCE(excluded.seller_name, op_purchase_order.seller_name),
            payment_amount = CASE WHEN excluded.payment_amount > 0 THEN excluded.payment_amount ELSE op_purchase_order.payment_amount END,
            goods_amount = CASE WHEN excluded.goods_amount > 0 THEN excluded.goods_amount ELSE op_purchase_order.goods_amount END,
            status = excluded.status,
            send_at = COALESCE(excluded.send_at, op_purchase_order.send_at),
            logistics_company = COALESCE(excluded.logistics_company, op_purchase_order.logistics_company),
            logistics_no = COALESCE(excluded.logistics_no, op_purchase_order.logistics_no),
            note = COALESCE(excluded.note, op_purchase_order.note),
            gmt_modified = excluded.gmt_modified,
            items_json = CASE WHEN excluded.items_json IS NOT NULL AND excluded.items_json LIKE '%thumbUrl%'
                              THEN excluded.items_json ELSE op_purchase_order.items_json END,
            link_status = 'linked'
           RETURNING id`
      )
      .get(
        purchaseSn || null,
        platform,
        buyerAccount,
        buyerUserId,
        sellerName,
        Math.round((Number(paymentAmount) || 0) * 100) / 100,
        Math.round((Number(paymentAmount) || 0) * 100) / 100,
        status,
        now,
        logisticsNo ? sendAt || now : null,
        logisticsCompany,
        logisticsNo,
        note,
        randomUUID(),
        now,
        now,
        itemsJson
      );
    const poId = Number(poRes?.id ?? db.prepare(`SELECT id FROM op_purchase_order WHERE platform=? AND purchase_sn=?`).get(platform, purchaseSn).id);

    // 2) 建关联(link) + 回写产品行采购金额
    //    auto 模式: allocated_amount 占位 0,只累加 purchase_num;金额由 reallocateAutoLinks 按数量加权绝对重算
    //    manual 模式: 用前端传入的 amount 增量累加 purchase_amount 和 total_purchase_amount
    const insLink = db.prepare(
      `INSERT OR IGNORE INTO op_purchase_link (purchase_order_id, package_id, ozon_order_item_id, allocated_amount, quantity, alloc_mode, gmt_create)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const pkgSetSql = `
        head_shipped_at = COALESCE(?, head_shipped_at),
        purchase_status = 'complete',
        operate_status = CASE WHEN operate_status = 'wait_process' THEN 'wait_stock' ELSE operate_status END,
        gmt_modified = ?`;

    if (isAuto) {
      // auto: 插入 link(allocated_amount=0 占位),只累加 purchase_num
      // 2026-09-28 修复:重复提交同一 (采购单,包裹,行) 时 link 被 IGNORE,采购数不能再累加
      // ——重复提交语义 = 按新金额更新采购单并重算全部分摊(reallocateAutoLinks 绝对重算,天然幂等;
      //   批量关联/单包裹重提交改金额均依赖此行为,payment_amount 的 upsert CASE(>0 才覆盖)承接金额变更)
      const updItemQty = db.prepare(
        `UPDATE op_ozon_order_item SET purchase_num = purchase_num + ?, gmt_modified = ? WHERE id = ?`
      );
      for (const it of items) {
        const qty = Number(it.quantity) || 0;
        if (!it.itemId) continue;
        const r = insLink.run(poId, packageId, it.itemId, 0, qty, 'auto', now);
        if (r && r.changes) updItemQty.run(qty, now, it.itemId);
      }
      // 包裹状态更新(total_purchase_amount 由 reallocateAutoLinks 设绝对值,这里不增量)
      db.prepare(`UPDATE op_package SET ${pkgSetSql} WHERE id = ?`)
        .run(logisticsNo ? sendAt || now : null, now, packageId);
      // 重算该采购单所有 auto 关联的分摊金额(含已关联的其他包裹)
      reallocateAutoLinks(poId);
    } else {
      // manual: 手动指定分摊金额(2026-09-19 语义重构)
      // 同 (po,package,item) 已有关联 → 覆盖金额/数量(重复提交=覆盖,对齐妙手与 auto 模式绝对重算语义)
      // item/package 聚合从 links SUM 绝对重算,消除增量累加导致的虚增
      const affectedItems = new Set();
      let total = 0;
      for (const it of items) {
        const amount = Math.round((Number(it.amount) || 0) * 100) / 100;
        const qty = Number(it.quantity) || 0;
        if (!it.itemId) continue;
        const exist = db
          .prepare(`SELECT id FROM op_purchase_link WHERE purchase_order_id = ? AND package_id = ? AND ozon_order_item_id = ?`)
          .get(poId, packageId, it.itemId);
        if (exist) {
          db.prepare(`UPDATE op_purchase_link SET allocated_amount = ?, quantity = ?, alloc_mode = 'manual' WHERE id = ?`)
            .run(amount, qty, exist.id);
        } else {
          insLink.run(poId, packageId, it.itemId, amount, qty, 'manual', now);
        }
        affectedItems.add(it.itemId);
        total += amount;
      }
      // 产品行聚合绝对重算(该 item 全部 links 的分摊/数量合计)
      const aggItem = db.prepare(
        `SELECT COALESCE(SUM(allocated_amount),0) AS amt, COALESCE(SUM(quantity),0) AS qty FROM op_purchase_link WHERE ozon_order_item_id = ?`
      );
      for (const itemId of affectedItems) {
        const a = aggItem.get(itemId);
        db.prepare(`UPDATE op_ozon_order_item SET purchase_amount = ?, purchase_num = ?, gmt_modified = ? WHERE id = ?`)
          .run(Math.round(a.amt * 100) / 100, a.qty, now, itemId);
      }
      // 包裹聚合绝对重算 + 采购状态 + 国内物流 + 流转待入库
      const aggPkg = db
        .prepare(`SELECT COALESCE(SUM(allocated_amount),0) AS total FROM op_purchase_link WHERE package_id = ?`)
        .get(packageId);
      db.prepare(`UPDATE op_package SET total_purchase_amount = ?, ${pkgSetSql} WHERE id = ?`)
        .run(Math.round(aggPkg.total * 100) / 100, logisticsNo ? sendAt || now : null, now, packageId);
      // 采购单金额跟随用户指定值(手填金额即实际采购成本,覆盖平台标称值;auto 模式提交平台金额仍会覆盖回来)
      if (total > 0) {
        db.prepare(`UPDATE op_purchase_order SET payment_amount = ?, goods_amount = ?, gmt_modified = ? WHERE id = ?`)
          .run(Math.round(total * 100) / 100, Math.round(total * 100) / 100, now, poId);
      }
    }

    return poId;
  });

  return { purchaseOrderId: poId, packageId };
}

/**
 * 修改已有采购关联的分摊金额(2026-09-19:采购弹窗取消「自动填写金额」后手填保存的真正语义)
 * items: [{ itemId, amount }] —— amount 为该行新的分摊金额(amount<=0 的行跳过)
 * 语义:不新增采购单,只把已有 (po,package,item) link 的 allocated_amount 改为手填值;
 *       该行在本包裹必须只有一单已有采购(归属唯一),多单归属报错请逐单处理
 */
function updatePurchaseAlloc({ packageId, items }) {
  const pkg = db.prepare(`SELECT * FROM op_package WHERE id = ?`).get(packageId);
  if (!pkg) throw new Error(`包裹不存在: ${packageId}`);
  // 已取消包裹允许修改分摊(2026-09-19 需求:取消单利润=−采购,分摊金额需可修正)
  if (pkg.is_ignored) throw new Error('包裹已搁置,请先恢复');

  const now = nowIso();
  const affectedPos = new Set();
  const affectedItems = new Set();
  let total = 0;

  runInTx(() => {
    for (const it of items) {
      const amount = Math.round((Number(it.amount) || 0) * 100) / 100;
      if (!it.itemId || !(amount > 0)) continue;
      const links = db
        .prepare(`SELECT id, purchase_order_id FROM op_purchase_link WHERE package_id = ? AND ozon_order_item_id = ?`)
        .all(packageId, it.itemId);
      if (!links.length) throw new Error(`存在无已有采购关联的产品行,无法修改分摊金额(如需新增采购请勾选平台订单或填写采购单号)`);
      if (links.length > 1) throw new Error(`有产品行在本包裹关联了 ${links.length} 单采购,无法确定修改哪一单,请逐单删除后重录`);
      // 置为 manual:该行金额此后为手动指定,不再被 reallocateAutoLinks 按平台金额加权覆盖
      db.prepare(`UPDATE op_purchase_link SET allocated_amount = ?, alloc_mode = 'manual' WHERE id = ?`)
        .run(amount, links[0].id);
      affectedPos.add(links[0].purchase_order_id);
      affectedItems.add(it.itemId);
      total += amount;
    }
    if (!affectedItems.size) throw new Error('未填写任何要修改的金额');

    // 产品行聚合绝对重算(该 item 全部 links 的分摊/数量合计)
    const aggItem = db.prepare(
      `SELECT COALESCE(SUM(allocated_amount),0) AS amt, COALESCE(SUM(quantity),0) AS qty FROM op_purchase_link WHERE ozon_order_item_id = ?`
    );
    for (const itemId of affectedItems) {
      const a = aggItem.get(itemId);
      db.prepare(`UPDATE op_ozon_order_item SET purchase_amount = ?, purchase_num = ?, gmt_modified = ? WHERE id = ?`)
        .run(Math.round(a.amt * 100) / 100, a.qty, now, itemId);
    }
    // 包裹聚合绝对重算
    const aggPkg = db
      .prepare(`SELECT COALESCE(SUM(allocated_amount),0) AS total FROM op_purchase_link WHERE package_id = ?`)
      .get(packageId);
    db.prepare(`UPDATE op_package SET total_purchase_amount = ?, gmt_modified = ? WHERE id = ?`)
      .run(Math.round(aggPkg.total * 100) / 100, now, packageId);
    // 涉及的采购单金额跟随用户指定值(手填金额即实际采购成本)
    for (const poId of affectedPos) {
      const poTotal = db
        .prepare(`SELECT COALESCE(SUM(allocated_amount),0) AS total FROM op_purchase_link WHERE purchase_order_id = ?`)
        .get(poId);
      db.prepare(`UPDATE op_purchase_order SET payment_amount = ?, goods_amount = ?, gmt_modified = ? WHERE id = ?`)
        .run(Math.round(poTotal.total * 100) / 100, Math.round(poTotal.total * 100) / 100, now, poId);
    }
  });

  return { packageId, updatedItems: affectedItems.size, total: Math.round(total * 100) / 100 };
}

/**
 * 手动录入/修改采购单国内物流单号(2026-09-20,咸鱼等无物流接口平台)
 * 场景:咸鱼列表接口不返回物流单号,卖家发货后用户从咸鱼订单/聊天中复制单号手动录入
 * 语义:
 *   - logisticsNo 必填,覆盖写入(支持逗号分隔多个,与弹窗导入口径一致)
 *   - logisticsCompany 传了才覆盖(不传保留原值)
 *   - 状态联动:wait_send/wait_pay → shipped(已有终态不动);send_at 首次有单号时补 now
 *   - 包裹聚合:该采购单关联的全部包裹(拼单可多包裹)补 head_shipped_at
 *     (2026-11-06 阶段2:采购物流单号不再写入包裹 head_logistics_no,该字段只剩 OGL 单号旧值兜底语义)
 */
function updatePurchaseLogistics({ purchaseOrderId, logisticsNo, logisticsCompany }) {
  const po = db
    .prepare(`SELECT id, logistics_no, send_at FROM op_purchase_order WHERE id = ?`)
    .get(Number(purchaseOrderId));
  if (!po) throw new Error(`采购单不存在: ${purchaseOrderId}`);
  const no = String(logisticsNo || '').trim();
  if (!no) throw new Error('物流单号不能为空');

  const now = nowIso();
  const company = logisticsCompany == null ? null : String(logisticsCompany).trim() || null;
  let pkgIds = [];
  runInTx(() => {
    db.prepare(
      `UPDATE op_purchase_order
       SET logistics_no = ?,
           logistics_company = CASE WHEN ? THEN ? ELSE logistics_company END,
           status = CASE WHEN status IN ('wait_send', 'wait_pay') THEN 'shipped' ELSE status END,
           send_at = COALESCE(send_at, ?),
           gmt_modified = ?
       WHERE id = ?`
    ).run(no, company ? 1 : 0, company, now, now, po.id);
    // 关联包裹的头程物流补值(仅空值时写入,不覆盖已有)
    pkgIds = db
      .prepare(`SELECT DISTINCT package_id FROM op_purchase_link WHERE purchase_order_id = ?`)
      .all(po.id)
      .map((r) => r.package_id);
    if (pkgIds.length) {
      const ph = pkgIds.map(() => '?').join(',');
      db.prepare(
        `UPDATE op_package SET
           head_shipped_at = COALESCE(head_shipped_at, ?),
           gmt_modified = ?
         WHERE id IN (${ph})`
      ).run(now, now, ...pkgIds);
    }
  });
  return { purchaseOrderId: po.id, logisticsNo: no, logisticsCompany: company, packages: pkgIds.length };
}

/** 取消关联:冲回产品行金额 + 删除 link;采购单无剩余关联时置 unlinked
 *  auto 模式关联被删后,剩余 auto 关联的分摊金额会重新按 quantity 加权计算
 */
function unlinkPurchase(purchaseOrderId, packageId) {
  const now = nowIso();
  runInTx(() => {
    const links = db
      .prepare(`SELECT * FROM op_purchase_link WHERE purchase_order_id = ? AND package_id = ?`)
      .all(purchaseOrderId, packageId);
    if (!links.length) throw new Error('该采购单未关联此包裹');
    const hasAuto = links.some((l) => l.alloc_mode === 'auto');
    // 冲回产品行金额/数量(auto 模式下 purchase_amount 会被 reallocateAutoLinks 以绝对值覆盖,此处冲回无害)
    const updItem = db.prepare(
      `UPDATE op_ozon_order_item SET purchase_amount = MAX(0, purchase_amount - ?), purchase_num = MAX(0, purchase_num - ?), gmt_modified = ? WHERE id = ?`
    );
    let total = 0;
    for (const l of links) {
      updItem.run(l.allocated_amount, l.quantity, now, l.ozon_order_item_id);
      total += l.allocated_amount;
    }
    db.prepare(`DELETE FROM op_purchase_link WHERE purchase_order_id = ? AND package_id = ?`).run(
      purchaseOrderId,
      packageId
    );
    // 重算包裹聚合
    const agg = db
      .prepare(
        `SELECT COALESCE(SUM(allocated_amount), 0) AS total, COUNT(*) AS n
         FROM op_purchase_link WHERE package_id = ?`
      )
      .get(packageId);
    db.prepare(
      `UPDATE op_package SET total_purchase_amount = ?, purchase_status = ?, gmt_modified = ? WHERE id = ?`
    ).run(
      Math.round(agg.total * 100) / 100,
      agg.n > 0 ? 'complete' : 'none',
      now,
      packageId
    );
    // 采购单无剩余关联 → unlinked
    const rest = db
      .prepare(`SELECT COUNT(*) AS n FROM op_purchase_link WHERE purchase_order_id = ?`)
      .get(purchaseOrderId).n;
    if (rest === 0) {
      db.prepare(`UPDATE op_purchase_order SET link_status = 'unlinked', gmt_modified = ? WHERE id = ?`).run(
        now,
        purchaseOrderId
      );
    }
    // auto 模式:重算剩余 auto 关联的分摊金额(allocated_amount/total_purchase_amount/purchase_amount 绝对重算)
    if (hasAuto) {
      reallocateAutoLinks(purchaseOrderId);
    }
  });
}

/** 结算应计是否完整(2026-12-14):按配送方式分流
 *  非 OGL:国际配送 type 67(RfbsGlobalDelivery)
 *  OGL:国际配送 type 100(OzonGlobalLogisticsDelivery) + 销售佣金 type 69 已入账(负数)
 *       type 69 为 0 时佣金尚未入账,此时按真实口径结算会少扣佣金、利润虚高。
 *  @param {string} pkgIdExpr 包裹 id 表达式(如 'op_package.id' / 'p.id')
 */
function settledAccrualExistsSql(pkgIdExpr) {
  return `(
    EXISTS (SELECT 1 FROM op_accrual a WHERE a.package_id = ${pkgIdExpr} AND a.type_id = 67)
    OR EXISTS (
      SELECT 1 FROM op_package p2 JOIN op_ozon_order o2 ON o2.id = p2.ozon_order_id
      WHERE p2.id = ${pkgIdExpr}
        AND o2.tpl_integration_type = 'ozon_outsourced'
        AND EXISTS (SELECT 1 FROM op_accrual a2 WHERE a2.package_id = p2.id AND a2.type_id = 100)
        AND EXISTS (SELECT 1 FROM op_accrual a3 WHERE a3.package_id = p2.id AND a3.type_id = 69 AND a3.amount < 0)
    )
  )`;
}

/** 应计同步后推进(2026-11;2026-12-14 支持 OGL):
 *  已签收(signed)且应计完整 → 已成功(settled);退货单不推进。幂等。
 */
function advanceSettledPackages() {
  const now = nowIso();
  return db
    .prepare(
      `UPDATE op_package
          SET operate_status = CASE WHEN operate_status = 'signed' THEN 'settled' ELSE operate_status END,
              gmt_modified = ?
        WHERE operate_status = 'signed'
          AND is_returned = 0
          AND ${settledAccrualExistsSql('op_package.id')}`
    )
    .run(now).changes;
}

/** 退回待处理:仅 wait_stock(待入库)可退;取消该包裹全部采购关联(冲回产品行金额/数量)
 *  并重置采购聚合(金额/国内物流/到货标记),回流 wait_process(维持语义:待处理=未采购)
 */
function revertToWaitProcess(packageId) {
  const pkg = db.prepare(`SELECT * FROM op_package WHERE id = ?`).get(packageId);
  if (!pkg) throw new Error(`包裹不存在: ${packageId}`);
  if (pkg.operate_status !== 'wait_stock') {
    throw new Error('仅「待入库」状态的包裹可退回待处理');
  }
  const now = nowIso();
  runInTx(() => {
    // 1) 冲回产品行金额/数量,删除该包裹全部关联
    const links = db
      .prepare(`SELECT * FROM op_purchase_link WHERE package_id = ?`)
      .all(packageId);
    const updItem = db.prepare(
      `UPDATE op_ozon_order_item SET purchase_amount = MAX(0, purchase_amount - ?), purchase_num = MAX(0, purchase_num - ?), gmt_modified = ? WHERE id = ?`
    );
    for (const l of links) {
      updItem.run(l.allocated_amount, l.quantity, now, l.ozon_order_item_id);
    }
    db.prepare(`DELETE FROM op_purchase_link WHERE package_id = ?`).run(packageId);
    // 2) 关联的采购单无剩余关联 → unlinked
    for (const poId of new Set(links.map((l) => l.purchase_order_id))) {
      const rest = db
        .prepare(`SELECT COUNT(*) AS n FROM op_purchase_link WHERE purchase_order_id = ?`)
        .get(poId).n;
      if (rest === 0) {
        db.prepare(`UPDATE op_purchase_order SET link_status = 'unlinked', gmt_modified = ? WHERE id = ?`).run(
          now,
          poId
        );
      }
    }
    // 3) 包裹回流 + 重置采购聚合
    //    2026-11-06 阶段2:不再清 head_logistics_no/company(该字段只剩 OGL 单号旧值兜底语义,与采购无关)
    db.prepare(
      `UPDATE op_package SET
        operate_status = 'wait_process',
        purchase_status = 'none',
        total_purchase_amount = 0,
        head_shipped_at = NULL,
        arrived_at = NULL,
        gmt_modified = ?
       WHERE id = ?`
    ).run(now, packageId);
  });
}

/** 清空包裹全部采购信息(采购弹窗"空表单保存"入口,2026-09-14)
 *  复用 clearPackagePurchaseInfo(妙手同步同款清除语义),并补齐其不触碰的
 *  purchase_status/头程物流/总额残留(逐单"取消关联"不清头程物流,这里统一归零)
 *  不回退 operate_status(对齐取消关联语义;回流待处理走 revertToWaitProcess)
 * @returns {{ cleared: number, hadPurchase: boolean }} cleared=删除的关联行数;hadPurchase=清前是否有任何采购信息
 */
function clearAllPurchase(packageId) {
  const pkg = db.prepare(`SELECT * FROM op_package WHERE id = ?`).get(packageId);
  if (!pkg) throw new Error(`包裹不存在: ${packageId}`);
  // 已取消包裹允许清空采购(2026-09-19 需求:取消单采购信息需可管理)
  if (pkg.is_ignored) throw new Error('包裹已搁置,请先恢复');
  const now = nowIso();
  return runInTx(() => {
    const hadPurchase =
      db.prepare(`SELECT 1 AS x FROM op_purchase_link WHERE package_id = ? LIMIT 1`).get(packageId) != null ||
      (Number(pkg.total_purchase_amount) || 0) !== 0 ||
      pkg.purchase_status !== 'none' ||
      pkg.head_shipped_at != null; // 2026-11-06 阶段2:指示器从 head_logistics_no(已属 OGL 语义)换成 head_shipped_at
    const cleared = clearPackagePurchaseInfo(packageId, now);
    // 归零残留聚合(clearPackagePurchaseInfo 无关联时提前返回,这些列不会被清)
    // 2026-11-06 阶段2:不清 head_logistics_no/company(OGL 单号旧值兜底,与采购无关)
    db.prepare(
      `UPDATE op_package SET
          total_purchase_amount = 0,
          purchase_status = 'none',
          head_shipped_at = NULL,
          gmt_modified = ?
       WHERE id = ?`
    ).run(now, packageId);
    return { cleared, hadPurchase };
  });
}

/** 搁置/恢复 */
function setIgnored(packageId, ignored) {
  db.prepare(`UPDATE op_package SET is_ignored = ?, gmt_modified = ? WHERE id = ?`).run(
    ignored ? 1 : 0,
    nowIso(),
    packageId
  );
  // 恢复搁置时补一次 Ozon 状态联动:搁置期间同步不推进(applyOzonStatus 跳过 is_ignored 包裹),
  // 恢复后按订单最新状态即时补齐(如已取消 → 直接进已取消 tab,不等下一轮 mid 轮对账)
  if (!ignored) {
    const o = db
      .prepare(
        `SELECT o.status, o.delivering_date, o.shipment_date
         FROM op_ozon_order o JOIN op_package p ON p.ozon_order_id = o.id WHERE p.id = ?`
      )
      .get(packageId);
    if (o?.status) {
      applyOzonStatus(packageId, o.status, {
        deliveringDate: o.delivering_date,
        shipmentDate: o.shipment_date,
      });
    }
  }
}

/** 已取消货件对账(2026-09-18):订单状态已是 cancelled/not_accepted 但包裹 operate_status 未跟上的,
 *  批量推进到已取消 tab。漏网场景:搁置期间同步不推进(applyOzonStatus 跳过 is_ignored)、
 *  fast 轮 cutoff 不回看导致过期单长期无人触碰。幂等,无匹配行时零成本。 */
function reconcileCancelledPackages() {
  const r = db
    .prepare(
      `UPDATE op_package SET operate_status = 'cancelled', gmt_modified = ?
       WHERE is_ignored = 0
         AND operate_status != 'cancelled'
         AND ozon_order_id IN (
           SELECT id FROM op_ozon_order WHERE status IN ('cancelled', 'not_accepted')
         )`
    )
    .run(nowIso());
  return Number(r.changes);
}

/** 更新包裹本地备注/标签(2026-09-15)
 * @param {number} packageId
 * @param {{ note?: string|null, tags?: string[] }} meta
 *   - note:传 undefined 不动;传 null/'' 清空
 *   - tags:传 undefined 不动;数组(空数组清空),存逗号分隔
 * 返回更新后的 { note, tags }
 */
function updatePackageMeta(packageId, meta = {}) {
  const pkg = db.prepare(`SELECT id FROM op_package WHERE id = ?`).get(packageId);
  if (!pkg) return null;
  const sets = [];
  const vals = [];
  if (meta.note !== undefined) {
    sets.push('note = ?');
    vals.push(meta.note || null);
  }
  if (meta.tags !== undefined) {
    // 写入前去重(保留首次出现顺序,trim+去空),杜绝历史/竞态引入的重复 tag
    const cleanTags = Array.isArray(meta.tags)
      ? [...new Set(meta.tags.map((t) => String(t).trim()).filter(Boolean))]
      : [];
    sets.push('tags = ?');
    vals.push(cleanTags.join(',') || null);
  }
  if (sets.length) {
    sets.push('gmt_modified = ?');
    vals.push(nowIso());
    db.prepare(`UPDATE op_package SET ${sets.join(', ')} WHERE id = ?`).run(...vals, packageId);
  }
  return db.prepare(`SELECT note, tags FROM op_package WHERE id = ?`).get(packageId);
}

/** 标记已打印面单(打单/交运两步):
 *   wait_stick → wait_dispatch(打单完成,记录打单时间 waybill_printed_at;扫描打单页)
 *   wait_dispatch → dispatching(个人自发货打印并发货:重量已录,打印面单成功后推进,记录交运时间 dispatched_at;订单处理页)
 *   两个时间字段分开记录,不再互相覆盖。
 */
function markWaybillPrinted(packageId) {
  const now = nowIso();
  db.prepare(
    `UPDATE op_package SET
      waybill_printed_at = CASE WHEN operate_status = 'wait_stick' THEN ? ELSE waybill_printed_at END,
      dispatched_at = CASE WHEN operate_status = 'wait_dispatch' THEN ? ELSE dispatched_at END,
      operate_status = CASE
        WHEN operate_status = 'wait_stick' THEN 'wait_dispatch'
        WHEN operate_status = 'wait_dispatch' THEN 'dispatching'
        ELSE operate_status END,
      gmt_modified = ?
     WHERE id = ?`
  ).run(now, now, now, packageId);
}

/** 批量取包裹的 posting_number + store_id(打印 Ozon 面单用) */
function getPackagePostings(packageIds) {
  if (!packageIds.length) return [];
  const ph = packageIds.map(() => '?').join(',');
  return db
    .prepare(
      `SELECT p.id AS packageId, o.posting_number AS postingNumber, o.store_id AS storeId
       FROM op_package p JOIN op_ozon_order o ON o.id = p.ozon_order_id
       WHERE p.id IN (${ph})`
    )
    .all(...packageIds);
}

/** 扫描打单提交:按 DB 当前状态权威校验,仅 wait_stick(待打单)时写入打单重量
 *  op_package.weight 即打单重量唯一载体(扫描录入/妙手同步共用,2026-09-13 确认)
 *  wait_stick → 称重打单:重量落库,前端打印面单后由 markWaybillPrinted 推进待发运(wait_dispatch)
 *             待发运的交运在订单处理/发运管理进行,不在扫描打单页
 *  2026-10-23:解除搁置订单打单限制(前端二次弹窗确认,保持搁置标记)
 *  @returns {{ found: false } | { found: true, canShip, operateStatus, isIgnored, waybillPrintedAt }}
 */
function scanShipSubmit(packageId, weightG) {
  const row = db
    .prepare(`SELECT operate_status, is_ignored, waybill_printed_at, dispatched_at FROM op_package WHERE id = ?`)
    .get(packageId);
  if (!row) return { found: false };
  const isIgnored = !!row.is_ignored;
  const canShip = row.operate_status === 'wait_stick';
  if (canShip) {
    db.prepare(`UPDATE op_package SET weight = ?, gmt_modified = ? WHERE id = ?`).run(
      weightG, nowIso(), packageId
    );
  }
  return {
    found: true,
    canShip,
    operateStatus: row.operate_status,
    isIgnored,
    waybillPrintedAt: row.waybill_printed_at || null,
    dispatchedAt: row.dispatched_at || null,
  };
}

/** 扫描打单更正重量:任意状态人工修正打单重量(2026-09-22 起解除交运限制)
 *  与妙手同步的"交运锁定"约束不同——锁定仅针对同步任务自动覆盖,人工更正是显式操作,允许写
 *  @returns {{ found: false } | { found: true, shipped, operateStatus, oldWeightG }}
 */
function scanShipCorrectWeight(packageId, weightG) {
  const row = db
    .prepare(`SELECT operate_status, waybill_printed_at, dispatched_at, weight FROM op_package WHERE id = ?`)
    .get(packageId);
  if (!row) return { found: false };
  db.prepare(`UPDATE op_package SET weight = ?, gmt_modified = ? WHERE id = ?`).run(
    weightG, nowIso(), packageId
  );
  return {
    found: true,
    shipped: row.dispatched_at != null, // 已交运(2026-11 起以 dispatched_at 判断,历史已回填)
    operateStatus: row.operate_status,
    oldWeightG: row.weight != null ? Number(row.weight) : null,
  };
}

/** 打单记录:按打单时间(waybill_printed_at,历史数据回退 dispatched_at)UTC 区间查已打单包裹(扫描打单页右侧栏)
 *  @param {Object} filters { startAt, endAt, page, pageSize }
 *  startAt/endAt 为 UTC ISO 字符串,区间 [startAt, endAt);按打单时间倒序
 *  采购关联已聚合进 purchaseLinks(每包裹);items/weights 由路由层富化
 */
function listPrintedPackages({ startAt, endAt, page, pageSize } = {}) {
  const pageNo = Math.max(1, Number(page) || 1);
  // 上限 500:扫描打单记录不分页,前端一次拉全量滚动浏览(2026-09-16)
  const size = Math.min(500, Math.max(1, Number(pageSize) || 20));
  const shipTs = `COALESCE(p.waybill_printed_at, p.dispatched_at)`;
  const where = `${shipTs} IS NOT NULL AND ${shipTs} >= ? AND ${shipTs} < ?`;
  const params = [startAt, endAt];
  const total = db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM op_package p JOIN op_ozon_order o ON o.id = p.ozon_order_id
       WHERE ${where}`
    )
    .get(...params).n;
  const rows = db
    .prepare(
      `SELECT p.*, o.posting_number, o.order_number, o.order_id AS ozon_api_order_id, o.parent_posting_number,
              o.status AS ozon_status, o.substatus, o.in_process_at, o.shipment_date,
              o.delivering_date, o.order_amount, o.buyer_name, o.buyer_city,
              o.delivery_method_name, o.warehouse_name, o.store_id, o.tpl_integration_type, o.cancellation_json
       FROM op_package p
       JOIN op_ozon_order o ON o.id = p.ozon_order_id
       WHERE ${where}
       ORDER BY ${shipTs} DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, size, (pageNo - 1) * size);
  const packages = rows.map(rowToPackage);
  if (packages.length) {
    const links = getPurchasesByPackageIds(packages.map((p) => p.id)).links;
    const linksByPkg = new Map();
    for (const l of links) {
      if (!linksByPkg.has(l.packageId)) linksByPkg.set(l.packageId, []);
      linksByPkg.get(l.packageId).push(l);
    }
    for (const p of packages) p.purchaseLinks = linksByPkg.get(p.id) || [];
  }
  return { total, page: pageNo, pageSize: size, packages };
}

// ── 打印日志(print-agent 转发,2026-10-22)──────────────────────
// 北京时间日界 → UTC 区间(与打单记录同口径):北京 00:00 = UTC 前一日 16:00
function beijingDayRangeUtc(day) {
  const bjNow = new Date(Date.now() + 8 * 3600_000);
  let start = Date.UTC(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate()) - 8 * 3600_000;
  if (day === 'yesterday') start -= 86400_000;
  return { startAt: new Date(start).toISOString(), endAt: new Date(start + 86400_000).toISOString() };
}

/** 写入一条打印日志(成功/失败都记) */
function insertPrintLog({ packageId, postingNumber, storeId, printer, source, status, error, durationMs, ip }) {
  db.prepare(
    `INSERT INTO print_log (package_id, posting_number, store_id, printer, source, status, error, duration_ms, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    packageId ?? null,
    postingNumber ?? null,
    storeId ?? null,
    printer ?? '',
    source ?? 'print-package',
    status,
    error ?? null,
    durationMs ?? null,
    ip ?? null,
    new Date().toISOString()
  );
}

/** 打印日志分页查询:按北京时间日界过滤,支持状态/关键字(货件号/店铺/打印机) */
function listPrintLogs({ day = 'today', page = 1, pageSize = 50, status = '', keyword = '' } = {}) {
  const { startAt, endAt } = beijingDayRangeUtc(day);
  const pageNo = Math.max(1, Number(page) || 1);
  const size = Math.min(500, Math.max(1, Number(pageSize) || 50));
  const where = ['created_at >= ?', 'created_at < ?'];
  const params = [startAt, endAt];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  if (keyword) {
    where.push('(posting_number LIKE ? OR store_id LIKE ? OR printer LIKE ? OR error LIKE ?)');
    const kw = `%${keyword}%`;
    params.push(kw, kw, kw, kw);
  }
  const whereSql = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS c FROM print_log WHERE ${whereSql}`).get(...params).c;
  const logs = db
    .prepare(`SELECT * FROM print_log WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, size, (pageNo - 1) * size);
  return { total, page: pageNo, pageSize: size, logs };
}

/** 打印统计:当日/昨日 成功失败数 + 按打印机分组 */
function printStats({ day = 'today' } = {}) {
  const { startAt, endAt } = beijingDayRangeUtc(day);
  const statusRows = db
    .prepare(`SELECT status, COUNT(*) AS c FROM print_log WHERE created_at >= ? AND created_at < ? GROUP BY status`)
    .all(startAt, endAt);
  const total = statusRows.reduce((s, r) => s + r.c, 0);
  const success = statusRows.find((r) => r.status === 'success')?.c || 0;
  const failed = statusRows.find((r) => r.status === 'failed')?.c || 0;
  const byPrinter = db
    .prepare(
      `SELECT printer, status, COUNT(*) AS c
       FROM print_log WHERE created_at >= ? AND created_at < ?
       GROUP BY printer, status ORDER BY c DESC`
    )
    .all(startAt, endAt);
  return {
    total,
    success,
    failed,
    failRate: total ? Math.round((failed / total) * 1000) / 10 : 0,
    byPrinter,
  };
}

/** 查询已成功打印过的货运标签 ID 集合(2026-10-25)
 *  print-container-label(服务器直打)与 print(前端服务器转发)两条链路都记录,
 *  posting_number 存 labelId,status='success' 才算已打印;返回 Set<number>
 */
function listPrintedContainerLabelIds({ storeId, labelIds = [] } = {}) {
  const ids = (Array.isArray(labelIds) ? labelIds : [])
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
  if (!storeId || !ids.length) return new Set();
  const marks = ids.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT DISTINCT CAST(posting_number AS INTEGER) AS label_id FROM print_log
       WHERE source IN ('print-container-label', 'print') AND status = 'success'
         AND store_id = ? AND posting_number IN (${marks})`
    )
    .all(storeId, ...ids.map(String));
  return new Set(rows.map((r) => r.label_id));
}

/** 按采购单号查询已关联包裹(拼单提示 + auto 分摊预览用)
 *  返回每个已关联包裹的: 分摊金额合计、数量合计、alloc_mode 列表(auto 预览重算用)
 */
function lookupPurchase(platform, purchaseSn) {
  const po = db
    .prepare(
      `SELECT id, purchase_sn, platform, payment_amount, status
       FROM op_purchase_order WHERE platform = ? AND purchase_sn = ?`
    )
    .get(platform, purchaseSn);
  if (!po) return { exists: false };
  const linkedPackages = db
    .prepare(
      `SELECT pl.package_id, p.package_no, o.posting_number,
              SUM(pl.allocated_amount) AS allocated_amount,
              SUM(pl.quantity) AS quantity,
              GROUP_CONCAT(DISTINCT pl.alloc_mode) AS alloc_modes
       FROM op_purchase_link pl
       JOIN op_package p ON p.id = pl.package_id
       JOIN op_ozon_order o ON o.id = p.ozon_order_id
       WHERE pl.purchase_order_id = ?
       GROUP BY pl.package_id
       ORDER BY pl.package_id`
    )
    .all(po.id);
  return {
    exists: true,
    purchaseOrderId: po.id,
    purchaseSn: po.purchase_sn,
    paymentAmount: po.payment_amount,
    status: po.status,
    linkedPackages,
  };
}

/**
 * 清空包裹在本系统的全部采购信息(妙手同步覆盖前调用,以妙手数据为准)
 * 语义对齐 revertToWaitProcess 的清除部分,但不回退 operate_status、不触碰 arrived_at/weight/note:
 *   1) 冲回产品行 purchase_amount/purchase_num,删除该包裹全部 op_purchase_link
 *   2) 受影响采购单无剩余关联 → unlinked;仍有 auto 关联 → 按剩余数量重新加权分摊(拼单冲回)
 *   3) 重置包裹采购聚合(total_purchase_amount/头程发货时间),等待妙手数据重新写入
 *      (2026-11-06 阶段2:不清 head_logistics_no/company —— 该字段只剩 OGL 单号旧值兜底语义,与采购无关)
 * @returns 清除的关联行数(0=本地本就无采购信息)
 */
function clearPackagePurchaseInfo(packageId, now) {
  const links = db.prepare(`SELECT * FROM op_purchase_link WHERE package_id = ?`).all(packageId);
  if (!links.length) return 0;
  const updItem = db.prepare(
    `UPDATE op_ozon_order_item SET purchase_amount = MAX(0, purchase_amount - ?), purchase_num = MAX(0, purchase_num - ?), gmt_modified = ? WHERE id = ?`
  );
  for (const l of links) {
    updItem.run(l.allocated_amount, l.quantity, now, l.ozon_order_item_id);
  }
  db.prepare(`DELETE FROM op_purchase_link WHERE package_id = ?`).run(packageId);
  for (const poId of new Set(links.map((l) => l.purchase_order_id))) {
    const rest = db
      .prepare(`SELECT COUNT(*) AS n, SUM(alloc_mode = 'auto') AS autoN FROM op_purchase_link WHERE purchase_order_id = ?`)
      .get(poId);
    if (rest.n === 0) {
      db.prepare(`UPDATE op_purchase_order SET link_status = 'unlinked', gmt_modified = ? WHERE id = ?`).run(now, poId);
    } else if (rest.autoN > 0) {
      // 拼单:剩余 auto 关联按数量重新加权分摊
      reallocateAutoLinks(poId);
    }
  }
  db.prepare(
    `UPDATE op_package SET
        total_purchase_amount = 0,
        head_shipped_at = NULL,
        gmt_modified = ?
     WHERE id = ?`
  ).run(now, packageId);
  return links.length;
}

/**
 * 从妙手同步:把妙手订单的重量/备注/妙手口径采购金额/采购订单信息同步到本地 op_package + op_purchase_order
 * @param {Object} opts
 * @param {number[]} [opts.packageIds]  限定同步的 op_package.id 列表(不传=同步 logistics_no 非空的全部)
 * @returns {{ synced: number, skipped: number, purchases: number, advanced: number, cleared: number, errors: string[] }}
 *
 * 关联键:op_package.logistics_no = miaoshou_package.posting_number
 * 覆盖策略:
 *   - weight/note/ms_purchase_amount:妙手值覆盖本地(NULL 不覆盖,保留本地已有)
 *   - 妙手侧有采购单的包裹:先清空本地该包裹全部采购信息(关联/金额/头程物流),再写入妙手数据(以妙手为准)
 *   - op_purchase_order:ON CONFLICT(platform, purchase_sn) DO UPDATE,payment_amount 用 CASE 保护
 *   - op_purchase_link:INSERT OR IGNORE;upsert 冲突时 link_status 强制回 'linked'(同步即重建关联)
 * 平台映射:天猫(tmall)→ 淘宝(taobao),其它直接映射
 */
// 1688/淘宝 平台登录名 → 配置账号名(PLATFORM_ACCOUNTS_ALI1688/TAOBAO;实测映射 2026-09-16:
// linqx=清祥17 buyerUserId 658750087(淘宝 unb 同值)/ chenlin=atenlin3 / linrh=tb537642872 / yefu=tb4467638421)
// 采购买家(buyer_account)统一落库/展示为配置账号名(PLATFORM_ACCOUNTS_*)
const ALI_LOGIN_TO_ACCOUNT = { 清祥17: 'linqx', atenlin3: 'chenlin', tb537642872: 'linrh', tb4467638421: 'yefu' };
/** 采购买家账号归一:平台登录名翻译成配置账号名;其它原样
 *  1688/淘宝:按映射表;拼多多:PLATFORM_ACCOUNTS_PDD=linqx 单账号,PCC01/YQL001 等一律 linqx */
function normalizeBuyerAccount(platform, buyerAccount) {
  if (!buyerAccount) return buyerAccount;
  if (platform === 'yangkeduo') return 'linqx';
  if (platform !== '1688' && platform !== 'taobao') return buyerAccount;
  return ALI_LOGIN_TO_ACCOUNT[buyerAccount] || buyerAccount;
}
function syncFromMiaoshou({ packageIds } = {}) {
  // 1) 选取本地包裹(有 logistics_no,可按 packageIds 限定)
  const idFilter = Array.isArray(packageIds) && packageIds.length > 0;
  const pkgs = idFilter
    ? db.prepare(`SELECT id, logistics_no FROM op_package WHERE id IN (${packageIds.map(() => '?').join(',')}) AND logistics_no IS NOT NULL`).all(...packageIds)
    : db.prepare(`SELECT id, logistics_no FROM op_package WHERE logistics_no IS NOT NULL`).all();
  if (pkgs.length === 0) return { synced: 0, skipped: 0, purchases: 0, errors: [] };

  // 2) JOIN 妙手包裹 by posting_number = logistics_no
  const logisticsNos = pkgs.map((p) => p.logistics_no);
  const msRows = db.prepare(
    `SELECT mp.id AS ms_pkg_id, mp.posting_number, mp.weighing_weight, mp.note, mp.purchase_amount AS ms_purchase_amount,
            mp.flag_remarks AS ms_flag_remarks, mp.quantity AS ms_quantity
     FROM miaoshou_package mp
     WHERE mp.posting_number IN (${logisticsNos.map(() => '?').join(',')})`
  ).all(...logisticsNos);
  const msMap = new Map(msRows.map((r) => [r.posting_number, r]));

  // 3) 预编译语句
  // weight 交运锁(2026-09-13):打单重量一经交运(waybill_printed_at 非空)且已有值即锁定,
  // 妙手同步不再覆盖(本系统替代妙手 ERP,扫描打单录入的实物秤重优先);未交运或本地为空时正常覆盖
  const updPkg = db.prepare(
    `UPDATE op_package
       SET weight = CASE
             WHEN waybill_printed_at IS NOT NULL AND weight IS NOT NULL THEN weight
             ELSE COALESCE(?, weight)
           END,
           note = COALESCE(?, note),
           ms_purchase_amount = COALESCE(?, ms_purchase_amount),
           ms_flag_remarks = COALESCE(?, ms_flag_remarks),
           ms_synced_at = ?,
           gmt_modified = ?
     WHERE id = ?`
  );
  // 妙手采购单 upsert:天猫(tmall)→ 淘宝(taobao),其它直接映射
  // payment_amount 用 CASE 保护(>0 才覆盖,对齐 submitPurchase 的拼单保护)
  // status 枚举翻译:has_send→shipped, has_sign→signed, 其它→wait_send
  // link_status 冲突时强制回 'linked'(同步即重建关联;清除步骤可能刚把它置为 unlinked)
  // sync_uuid 仅 INSERT 时生成,冲突时保留原值(跨机同步判重键)
  const upsertPo = db.prepare(
    `INSERT INTO op_purchase_order (purchase_sn, platform, purchase_channel, buyer_account, seller_name,
        payment_amount, goods_amount, status, pay_at, send_at, logistics_company, logistics_no,
        last_trace_desc, note, sync_uuid, gmt_create, gmt_modified)
     VALUES (?, ?, 'platform_order', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(platform, purchase_sn) DO UPDATE SET
        buyer_account = COALESCE(excluded.buyer_account, op_purchase_order.buyer_account),
        seller_name = COALESCE(excluded.seller_name, op_purchase_order.seller_name),
        payment_amount = CASE WHEN excluded.payment_amount > 0 THEN excluded.payment_amount ELSE op_purchase_order.payment_amount END,
        goods_amount = CASE WHEN excluded.goods_amount > 0 THEN excluded.goods_amount ELSE op_purchase_order.goods_amount END,
        status = excluded.status,
        link_status = 'linked',
        send_at = COALESCE(excluded.send_at, op_purchase_order.send_at),
        logistics_company = COALESCE(excluded.logistics_company, op_purchase_order.logistics_company),
        logistics_no = COALESCE(excluded.logistics_no, op_purchase_order.logistics_no),
        last_trace_desc = COALESCE(excluded.last_trace_desc, op_purchase_order.last_trace_desc),
        note = COALESCE(excluded.note, op_purchase_order.note),
        gmt_modified = excluded.gmt_modified
     RETURNING id`
  );
  const insLink = db.prepare(
    `INSERT OR IGNORE INTO op_purchase_link (purchase_order_id, package_id, allocated_amount, quantity, alloc_mode, gmt_create)
     VALUES (?, ?, 0, ?, 'auto', ?)`
  );
  // 查询妙手采购单(通过中间表 miaoshou_package_purchase_map)
  const getMsPurchases = db.prepare(
    `SELECT pur.purchase_sn, pur.platform, pur.buyer_account, pur.seller_name, pur.payment_amount,
            pur.status, pur.purchase_start_time, pur.send_at, pur.logistics_company, pur.logistics_no,
            pur.last_trace, pur.is_auto_rsync, map.raw_json
     FROM miaoshou_package_purchase_map map
     JOIN miaoshou_purchase pur ON pur.id = map.purchase_id
     WHERE map.package_id = ?`
  );
  // 状态推进:有采购单关联时,把 wait_process → wait_stock(对齐 submitPurchase 的 pkgSetSql)
  // 只前进不回退:CASE WHEN operate_status='wait_process' THEN 'wait_stock' ELSE operate_status END
  // 2026-11-06 阶段2:不再把采购物流单号/公司写入包裹 head_logistics_no(该字段只剩 OGL 旧值兜底语义),
  // 仅保留发货时间 head_shipped_at 的 COALESCE 补值
  const advanceStatus = db.prepare(
    `UPDATE op_package
       SET head_shipped_at = COALESCE(?, head_shipped_at),
           purchase_status = 'complete',
           operate_status = CASE WHEN operate_status = 'wait_process' THEN 'wait_stock' ELSE operate_status END,
           gmt_modified = ?
     WHERE id = ?`
  );

  // 妙手旗帜并入本地标签(2026-09-15 v3):flag_remarks 作为 tags 之一写入,统一展示/筛选/编辑
  // 幂等:tags 已含该值时保持原样(重复同步不重复添加);ms_flag_remarks 字段保留作溯源
  const mergeFlagToTags = db.prepare(
    `UPDATE op_package
        SET tags = CASE
              WHEN tags IS NULL OR tags = '' THEN ?
              WHEN (',' || tags || ',') LIKE ? THEN tags
              ELSE tags || ',' || ?
            END
      WHERE id = ?`
  );

  let synced = 0;
  let skipped = 0;
  let purchases = 0;
  let advanced = 0; // 状态推进的包裹数(wait_process → wait_stock)
  let cleared = 0;  // 清除本地旧采购信息的包裹数(妙手侧有采购单时先清后写)
  const errors = [];

  for (const p of pkgs) {
    const ms = msMap.get(p.logistics_no);
    if (!ms) {
      skipped++;
      continue;
    }
    try {
      const now = nowIso();
      // a) 更新本地 op_package 的重量/备注/妙手口径采购金额/妙手旗帜备注
      updPkg.run(
        ms.weighing_weight != null ? Number(ms.weighing_weight) : null,
        ms.note != null ? String(ms.note) : null,
        ms.ms_purchase_amount != null ? Number(ms.ms_purchase_amount) : null,
        ms.ms_flag_remarks != null ? String(ms.ms_flag_remarks) : null,
        now, now, p.id
      );
      // a2) 妙手旗帜并入本地标签(统一筛选/编辑;幂等不重复)
      // ms_flag_remarks 可能含多个旗帜(逗号分隔,如"补采购,完成发货"),拆分后逐个并入
      if (ms.ms_flag_remarks && String(ms.ms_flag_remarks).trim()) {
        const flags = String(ms.ms_flag_remarks).split(',').map((s) => s.trim()).filter(Boolean);
        for (const flag of flags) {
          mergeFlagToTags.run(flag, `%,${flag},%`, flag, p.id);
        }
      }
      // b) 同步妙手采购单到本地 op_purchase_order + op_purchase_link(事务包裹:清除+写入原子)
      const msPurchases = getMsPurchases.all(ms.ms_pkg_id);
      const hasMsPurchase = msPurchases.some((pur) => pur.purchase_sn && pur.platform);
      runInTx(() => {
        // b0) 妙手侧有采购信息 → 先清空本地该包裹全部采购信息(以妙手为准,避免新旧采购单混存/金额重复累计)
        if (hasMsPurchase && clearPackagePurchaseInfo(p.id, now) > 0) cleared++;
        let hasPurchaseLink = false; // 是否成功关联了至少一条采购单
        let headSendAt = null;       // 发货时间(取最后一条有 logistics_no 的采购单)
        for (const pur of msPurchases) {
          if (!pur.purchase_sn || !pur.platform) continue; // 缺关键字段跳过
          // 平台映射:天猫 → 淘宝(用户要求统一为淘宝)
          const localPlatform = pur.platform === 'tmall' ? 'taobao' : pur.platform;
          // status 枚举翻译:妙手 has_send/has_sign → 本地 shipped/signed
          let localStatus = 'wait_send';
          if (pur.status === 'has_send') localStatus = 'shipped';
          else if (pur.status === 'has_sign') localStatus = 'signed';
          // 采购金额:妙手采购单 payment_amount(0 表示手工单未填),回退妙手包裹级 purchase_amount
          // 手工单(isAuto=0,platform=other)在妙手侧 purchaseOrderPayment=null,
          // 但妙手包裹级 purchase_amount 有值(用户在妙手称重/结算时填的),作兜底
          const purAmount = (Number(pur.payment_amount) > 0)
            ? Math.round(Number(pur.payment_amount) * 100) / 100
            : (ms.ms_purchase_amount != null && Number(ms.ms_purchase_amount) > 0
                ? Math.round(Number(ms.ms_purchase_amount) * 100) / 100
                : 0);
          // 拼多多采购单号可能含特殊字符,统一 String
          const poId = upsertPo.get(
            String(pur.purchase_sn),
            localPlatform,
            normalizeBuyerAccount(localPlatform, pur.buyer_account) || null,
            pur.seller_name || null,
            purAmount,
            purAmount,
            localStatus,
            pur.purchase_start_time || null,
            pur.send_at || null,
            pur.logistics_company || null,
            pur.logistics_no || null,
            pur.last_trace || null,
            null, // 不覆盖本地 note
            randomUUID(),
            now, now
          )?.id;
          if (poId == null) {
            errors.push(`upsert 采购单失败:${pur.purchase_sn}`);
            continue;
          }
          // 关联表 INSERT OR IGNORE(link_status 已在 upsert 中重置为 linked)
          // quantity 取妙手包裹的 quantity(订单商品数量,用于 auto 模式加权分摊)
          const qty = Number(ms.ms_quantity) || 0;
          insLink.run(poId, p.id, qty, now);
          purchases++;
          hasPurchaseLink = true;
          // 记录发货时间(有 logistics_no 的采购单覆盖前面的;阶段2 起单号/公司只存采购单侧)
          if (pur.logistics_no) {
            headSendAt = pur.send_at || now;
          }
        }
        // c) 如果有关联采购单,推进状态 wait_process → wait_stock(对齐 submitPurchase 逻辑)
        //    有采购信息即视为"已提交采购",包裹应进入待入库
        if (hasPurchaseLink) {
          advanceStatus.run(headSendAt, now, p.id);
          advanced++;
        }
      });
      synced++;
    } catch (err) {
      errors.push(`包裹 ${p.id}(${p.logistics_no}): ${err.message}`);
    }
  }

  // c) 重算所有受影响包裹的 auto 分摊金额(按 quantity 加权)
  //    复用 reallocateAutoLinks,需先收集受影响的 purchase_order_id
  if (synced > 0) {
    const affectedPoIds = new Set();
    for (const p of pkgs) {
      const ms = msMap.get(p.logistics_no);
      if (!ms) continue;
      const msPurchases = getMsPurchases.all(ms.ms_pkg_id);
      for (const pur of msPurchases) {
        if (!pur.purchase_sn || !pur.platform) continue;
        const localPlatform = pur.platform === 'tmall' ? 'taobao' : pur.platform;
        const poRow = db.prepare(`SELECT id FROM op_purchase_order WHERE platform = ? AND purchase_sn = ?`).get(localPlatform, String(pur.purchase_sn));
        if (poRow) affectedPoIds.add(poRow.id);
      }
    }
    for (const poId of affectedPoIds) {
      try { reallocateAutoLinks(poId); } catch (err) { errors.push(`reallocate po#${poId}: ${err.message}`); }
    }
  }

  // d) 用券场景覆盖(2026-09-13 修复):包裹有 isAuto=0(不自动同步采购金额)的采购单且
  //    妙手包裹级 purchase_amount > 0 时,采购金额以妙手包裹级为准(用户已在妙手手动纠正)。
  //    reallocate 的采购单分摊口径在用券场景失真(券后实付 ≠ 采购成本,如 19.9 券后实付 9.9),
  //    对齐妙手订单页 miaoshou-list 的 ms_has_manual 兜底链(2026-09-04 修订)
  if (synced > 0) {
    const pkgIdSet = new Set(pkgs.map((p) => p.id));
    const manualRows = db.prepare(
      `SELECT op.id AS pkg_id, mp.purchase_amount AS ms_pkg_amount
       FROM op_package op
       JOIN miaoshou_package mp ON mp.posting_number = op.logistics_no
       WHERE mp.purchase_amount IS NOT NULL AND mp.purchase_amount > 0
         AND EXISTS (
           SELECT 1 FROM miaoshou_package_purchase_map m
           JOIN miaoshou_purchase pur ON pur.id = m.purchase_id
           WHERE m.package_id = mp.id AND pur.is_auto_rsync = 0
         )`
    ).all();
    const updTotal = db.prepare(`UPDATE op_package SET total_purchase_amount = ?, gmt_modified = ? WHERE id = ?`);
    for (const r of manualRows) {
      if (!pkgIdSet.has(r.pkg_id)) continue;
      updTotal.run(Math.round(Number(r.ms_pkg_amount) * 100) / 100, nowIso(), r.pkg_id);
    }
  }

  return { synced, skipped, purchases, advanced, cleared, errors };
}

export const orderPackageDao = {
  syncPosting,
  isFeishuNotified,
  claimFeishuNotify,
  releaseFeishuNotify,
  markFeishuNotified,
  reconcileSplitForPosting,
  reconcileCancelledPackages,
  applyOzonStatus,
  updateSyncCursor,
  getSyncCursors,
  recordOrderSyncLog,
  getOrderSyncLogs,
  tabCounts,
  upsertRfbsReturns,
  listPackages,
  aggregatePackages,
  getWeightsByPackageIds,
  findUnfulfilledCandidates,
  getItemsByOrderIds,
  findUncachedSkus,
  getPurchasesByPackageIds,
  getPackageDetail,
  getRecentPurchasesBySkus,
  submitPurchase,
  updatePurchaseAlloc,
  updatePurchaseLogistics,
  unlinkPurchase,
  revertToWaitProcess,
  clearAllPurchase,
  setIgnored,
  updatePackageMeta,
  listPackageTags,
  setTagOrder,
  markWaybillPrinted,
  advanceSettledPackages,
  getPackagePostings,
  scanShipSubmit,
  scanShipCorrectWeight,
  listPrintedPackages,
  insertPrintLog,
  listPrintLogs,
  printStats,
  listPrintedContainerLabelIds,
  lookupPurchase,
  syncFromMiaoshou,
  enrichPurchaseItems,
  listPendingPurchases,
  backfillProductCache,
};
