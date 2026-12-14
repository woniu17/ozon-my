// 价格/利润统一预览(2026-12-14)
// 唯一公式源:纯编排 profit-estimator,不复制任何佣金/配送/服务费公式。
// 使用方:POST /admin/api/price-manage/preview(价格管理/采购调价/H5/安卓共用)。
//
// 返回值语义:
//   unit     —— 单件口径:一份配送 + 一份电子服务费;用于每行展示与建议价
//   line     —— 行口径:qty 累加后一行一份配送/服务费;用于采购弹窗逐行展示
//   listing  —— 按 listingPrice(当前上架价)计算,仅用于"调整前/后"对比
//   suggested—— 目标成本利润率反推价(raw/ceil) + 按 ceil 重算的利润明细
//   package  —— 整包汇总:收入/采购/重量按数量累加,整包只计一份配送与一份服务费
//               (与 order-process computeProfit 的订单级预估一致)
import { estimateProfit, suggestPrice, DEFAULT_COMMISSION_RATE, VAT_RATE } from './profit-estimator.js';
import * as priceDao from '../db/dao/sqlite/price-dao.js';

const round2 = (n) => Math.round(n * 100) / 100;

function toNum(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function breakdownArgs({ amountCny, purchaseCny, weightG, deliveryMethodName, tplIntegrationType, rubCnyRate }) {
  return { amountCny, purchaseCny, weightG, deliveryMethodName, tplIntegrationType, rubCnyRate };
}

/** 在 estimateProfit(非 VAT)结果上叠 VAT:VAT=销售额×22%,成本=采购+VAT
 *  profit 金额不变(原利润已是 0.62P−D−F−C),仅重算成本利润率分母。
 */
function withVat(est, amountCny, purchaseCny, includeVat) {
  if (!est) return null;
  const vat = includeVat ? round2(amountCny * VAT_RATE) : 0;
  const costWithVat = round2(purchaseCny + vat);
  const profit = round2((Number(est.profit) || 0) - vat);
  return {
    ...est,
    profit,
    vat,
    costWithVat,
    profitRateCost: costWithVat > 0 ? Math.round((profit / costWithVat) * 10000) / 100 : null,
    profitRateSale: amountCny > 0 ? Math.round((profit / amountCny) * 10000) / 100 : null,
  };
}

/**
 * @param {object} p
 * @param {Array<object>} p.items 每行:{ sku?, amountCny?, purchaseCny?, qty?, weightG?, targetRate?, listingPrice? }
 * @param {string|null} [p.deliveryMethodName]
 * @param {string|null} [p.tplIntegrationType]
 * @param {number|null} [p.rubCnyRate]
 */
export function buildPricingPreview({
  items,
  deliveryMethodName = null,
  tplIntegrationType = null,
  rubCnyRate = null,
  includeVat = false,
}) {
  const outItems = [];
  let packageRevenue = 0;
  let packagePurchase = 0;
  let packageWeight = 0;
  let weightMissingAny = false;
  let validCount = 0;
  let partial = false;

  for (const raw of items) {
    const sku = raw?.sku != null ? String(raw.sku).trim() : '';
    let amount = toNum(raw?.amountCny);
    let purchase = toNum(raw?.purchaseCny);
    let weight = toNum(raw?.weightG);

    if (sku) {
      // 缺省字段由 SKU 基准解析(价格管理/小程序只传 sku + targetRate)
      const customs = amount == null || purchase == null || weight == null ? priceDao.getSkuCustoms(sku) : null;
      if (amount == null) amount = toNum(priceDao.getPriceCacheBySku(sku)?.price);
      if (purchase == null) purchase = toNum(customs?.custom_purchase_price);
      if (weight == null) weight = toNum(customs?.weight_g);
    }

    const qtyRaw = toNum(raw?.qty);
    const qty = qtyRaw != null && qtyRaw > 0 ? qtyRaw : 1;
    const targetRate = toNum(raw?.targetRate);
    const listingPrice = toNum(raw?.listingPrice);
    const hasWeight = weight != null && weight > 0;
    const weightG = hasWeight ? weight : null;
    // 逐行可覆盖配送方式(扫描发货页一次展示多个包裹,配送方式可能不同)
    const itemDeliveryMethod = raw?.deliveryMethodName || deliveryMethodName;
    const itemTplIntegrationType = raw?.tplIntegrationType || tplIntegrationType;

    let error = null;
    if (!(amount > 0)) error = 'missing_amount';
    else if (!(purchase > 0)) error = 'missing_purchase';

    if (error) {
      partial = true;
      outItems.push({
        sku: sku || null,
        amountCny: amount,
        purchaseCny: purchase,
        qty,
        weightG: weightG,
        unit: null,
        unitNoVat: null,
        unitVat: null,
        line: null,
        lineNoVat: null,
        lineVat: null,
        listing: null,
        listingNoVat: null,
        listingVat: null,
        suggested: null,
        error,
      });
      continue;
    }

    const unitNoVat = estimateProfit(
      breakdownArgs({
        amountCny: amount,
        purchaseCny: purchase,
        weightG,
        deliveryMethodName: itemDeliveryMethod,
        tplIntegrationType: itemTplIntegrationType,
        rubCnyRate,
      })
    );
    const unitVat = withVat(unitNoVat, amount, purchase, true);
    const unit = includeVat ? unitVat : unitNoVat;
    // 行口径:qty 累加后按一行一份配送/服务费计算,供采购弹窗逐行展示
    const lineEst = estimateProfit(
      breakdownArgs({
        amountCny: amount * qty,
        purchaseCny: purchase * qty,
        weightG: hasWeight ? weight * qty : null,
        deliveryMethodName: itemDeliveryMethod,
        tplIntegrationType: itemTplIntegrationType,
        rubCnyRate,
      })
    );
    const lineNoVat = {
      ...lineEst,
      revenue: round2(amount * qty),
      purchase: round2(purchase * qty),
    };
    const lineVat = {
      ...withVat(lineEst, amount * qty, purchase * qty, true),
      revenue: round2(amount * qty),
      purchase: round2(purchase * qty),
    };
    const line = includeVat ? lineVat : lineNoVat;
    let listingNoVat = null;
    let listingVat = null;
    if (listingPrice > 0) {
      const listingEst = estimateProfit(
        breakdownArgs({
          amountCny: listingPrice,
          purchaseCny: purchase,
          weightG,
          deliveryMethodName: itemDeliveryMethod,
          tplIntegrationType: itemTplIntegrationType,
          rubCnyRate,
        })
      );
      listingNoVat = listingEst;
      listingVat = withVat(listingEst, listingPrice, purchase, true);
    }
    const listing = includeVat ? listingVat : listingNoVat;

    let suggested = null;
    if (targetRate != null && Number.isFinite(targetRate) && hasWeight) {
      const rawPrice = suggestPrice({
        purchaseCny: purchase,
        weightG,
        targetRate,
        commissionRate: DEFAULT_COMMISSION_RATE,
        deliveryMethodName: itemDeliveryMethod,
        tplIntegrationType: itemTplIntegrationType,
        rubCnyRate,
        includeVat,
      });
      if (rawPrice != null) {
        // 取整可能跨 OGL 价值档,必须按取整价重算配送与服务费
        const ceilPrice = Math.ceil(rawPrice);
        const atCeilNoVat = estimateProfit(
          breakdownArgs({
            amountCny: ceilPrice,
            purchaseCny: purchase,
            weightG,
            deliveryMethodName: itemDeliveryMethod,
            tplIntegrationType: itemTplIntegrationType,
            rubCnyRate,
          })
        );
        const atCeilVat = withVat(atCeilNoVat, ceilPrice, purchase, true);
        suggested = {
          ...(includeVat ? atCeilVat : atCeilNoVat),
          raw: rawPrice,
          ceil: ceilPrice,
          noVatProfit: atCeilNoVat.profit,
          noVatProfitRateCost: atCeilNoVat.profitRateCost,
          vatProfit: atCeilVat.profit,
          vatProfitRateCost: atCeilVat.profitRateCost,
          vat: atCeilVat.vat,
          costWithVat: atCeilVat.costWithVat,
        };
      }
    }

    packageRevenue += amount * qty;
    packagePurchase += purchase * qty;
    if (hasWeight) packageWeight += weight * qty;
    else weightMissingAny = true;
    validCount += 1;

    outItems.push({
      sku: sku || null,
      amountCny: amount,
      purchaseCny: purchase,
      qty,
      weightG,
      unit,
      unitNoVat,
      unitVat,
      line,
      lineNoVat,
      lineVat,
      listing,
      listingNoVat,
      listingVat,
      suggested,
      error: null,
    });
  }

  let pkg = null;
  let pkgNoVat = null;
  let pkgVat = null;
  if (validCount > 0) {
    // 任一商品缺重量 → 整包重量视为缺失(配送不扣,服务费仍按整包价值扣)
    const packageWeightG = weightMissingAny ? null : packageWeight;
    const estNoVat = estimateProfit(
      breakdownArgs({
        amountCny: packageRevenue,
        purchaseCny: packagePurchase,
        weightG: packageWeightG,
        deliveryMethodName,
        tplIntegrationType,
        rubCnyRate,
      })
    );
    const estVat = withVat(estNoVat, packageRevenue, packagePurchase, true);
    const common = {
      revenue: round2(packageRevenue),
      purchase: round2(packagePurchase),
      weightG: packageWeightG,
      partial,
    };
    pkgNoVat = { ...estNoVat, ...common, deliveryGroup: estNoVat.deliveryGroup || null };
    pkgVat = { ...estVat, ...common, deliveryGroup: estVat.deliveryGroup || null };
    pkg = includeVat ? pkgVat : pkgNoVat;
  }

  return {
    rubCnyRate: rubCnyRate ?? null,
    items: outItems,
    package: pkg,
    packageNoVat: pkgNoVat,
    packageVat: pkgVat,
  };
}
