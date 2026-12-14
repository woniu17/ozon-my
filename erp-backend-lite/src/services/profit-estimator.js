// 利润预估公式(单点维护,2026-09-18 抽取自 order-process.js computeProfit 预估分支)
// 使用方:订单处理页(订单级口径)+ 价格管理页(单件口径)
// 口径:全 CNY(订单金额/售价/采购价/配送费同币种,实测 Ozon 结算币种为 CNY)
//   佣金 = 金额 × 16%
//   配送 = 按配送方式分流(2026-10-27):
//     - Доставка Ozon курьеру(tpl_integration_type=ozon_outsourced)→ OGL 分档费率
//       (value×weight 6 组,见 services/ogl-freight.js)
//     - 其他(ABT/OYX 等 aggregator)→ 旧线性公式 3.37 + 0.0281 × weight_g(ABT Economy Extra Small)
//   回款 escrow = 金额 − 佣金 − 配送;利润 = escrow − 采购
// 教训(project memory):利润口径必须单点维护,禁止两处各自实现漂移
import {
  estimateOglFreight,
  getOglGroup,
  estimateOglElectronicFeeCny,
  OGL_ELECTRONIC_FEE_RATE,
  OGL_ELECTRONIC_FEE_MIN_RUB,
  OGL_ELECTRONIC_FEE_MAX_RUB,
} from './ogl-freight.js';

// 电子服务费的唯一实现已移到 ogl-freight.js(拆单分析也要用,避免循环依赖);
// 这里继续导出,保持既有 import 方(order-process.js 等)不改。
export {
  estimateOglElectronicFeeCny,
  OGL_ELECTRONIC_FEE_RATE,
  OGL_ELECTRONIC_FEE_MIN_RUB,
  OGL_ELECTRONIC_FEE_MAX_RUB,
};

export const DEFAULT_COMMISSION_RATE = 0.16;
// 俄罗斯 VAT(2026-12 确认口径):平台从销售额毛扣 22%,成本 = 采购 + VAT。
// 仅价格管理显式 includeVat 时使用,其他客户端保持非 VAT 公式。
export const VAT_RATE = 0.22;
// ABT Economy Extra Small 线性公式(legacy,非 OGL 配送兜底)
export const DELIVERY_BASE_CNY = 3.37;
export const DELIVERY_PER_G_CNY = 0.0281;

const round2 = (n) => Math.round(n * 100) / 100;

/** 是否 OGL 配送(Доставка Ozon курьеру / ozon_outsourced) */
export function isOglDelivery(deliveryMethodName, tplIntegrationType) {
  if (String(tplIntegrationType || '') === 'ozon_outsourced') return true;
  const name = String(deliveryMethodName || '');
  return name.includes('Доставка Ozon курьеру') || name.includes('Ozon курьеру');
}

/**
 * 配送费估算(CNY)
 * OGL 走分档费率(valueCny 为申报价值,weightG 为重量);非 OGL 走 ABT 线性公式。
 * 重量缺失返回 null;OGL 超出费率范围(高价值/超重)回退 ABT 公式。
 * @param {{weightG:number, valueCny?:number, deliveryMethodName?:string, tplIntegrationType?:string}} p
 */
export function estimateDeliveryCny({ weightG, valueCny = null, deliveryMethodName, tplIntegrationType }) {
  const w = Number(weightG);
  if (weightG == null || !Number.isFinite(w) || w <= 0) return null;
  if (isOglDelivery(deliveryMethodName, tplIntegrationType)) {
    const { deliveryCny } = estimateOglFreight({ valueCny, weightG: w });
    if (deliveryCny != null) return deliveryCny;
    // 超出 OGL 费率范围(申报价值>22525 或重量>35kg)回退 ABT 公式
    return round2(DELIVERY_BASE_CNY + DELIVERY_PER_G_CNY * w);
  }
  return round2(DELIVERY_BASE_CNY + DELIVERY_PER_G_CNY * w);
}

/**
 * 预估利润(订单级与单件通用)
 * @param {object} p
 * @param {number} p.amountCny  订单金额(CNY)或单件售价(CNY)(OGL 时作为申报价值分档)
 * @param {number} p.purchaseCny 采购金额(CNY)或单件采购价(CNY)
 * @param {number|null} p.weightG 重量(g);null 走无重量兜底(配送不扣减,保守口径)
 * @param {string} [p.deliveryMethodName] 配送方式名(OGL 分流)
 * @param {string} [p.tplIntegrationType] tpl 集成类型(ozon_outsourced=OGL)
 * @returns {{commission,delivery?,deliveryGroup?,escrow,profit,profitRateCost,profitRateSale,estimated,weightG?,weightMissing?}}
 */
export function estimateProfit({ amountCny, purchaseCny, weightG, deliveryMethodName, tplIntegrationType, rubCnyRate = null }) {
  const amount = Number(amountCny) || 0;
  const purchase = Number(purchaseCny) || 0;
  const commission = round2(amount * DEFAULT_COMMISSION_RATE);
  const w = weightG != null ? Number(weightG) : null;
  const ogl = isOglDelivery(deliveryMethodName, tplIntegrationType);
  // 2026-11-16:OGL 电子服务费(2%,15~200 RUB);非 OGL 或汇率缺失为 null
  const serviceFee = ogl ? estimateOglElectronicFeeCny({ valueCny: amount, rubCnyRate }) : null;

  if (w != null && Number.isFinite(w)) {
    const delivery = estimateDeliveryCny({ weightG: w, valueCny: amount, deliveryMethodName, tplIntegrationType });
    const group = ogl ? getOglGroup(amount, w) : null;
    const escrow = round2(amount - commission - delivery - (serviceFee || 0));
    const profit = round2(escrow - purchase);
    return {
      commission,
      delivery,
      serviceFee,
      deliveryGroup: group?.name || null,
      escrow,
      profit,
      profitRateCost: purchase > 0 ? Math.round((profit / purchase) * 10000) / 100 : null,
      profitRateSale: amount > 0 ? Math.round((profit / amount) * 10000) / 100 : null,
      estimated: true,
      weightG: w,
    };
  }

  // 兜底:无重量,配送隐含在佣金内(原 16% 打包口径);电子服务费与重量无关,OGL 仍扣减
  const escrow = round2(amount - commission - (serviceFee || 0));
  const profit = round2(escrow - purchase);
  return {
    commission,
    serviceFee,
    escrow,
    profit,
    profitRateCost: purchase > 0 ? Math.round((profit / purchase) * 10000) / 100 : null,
    profitRateSale: amount > 0 ? Math.round((profit / amount) * 10000) / 100 : null,
    estimated: true,
    weightMissing: true,
  };
}

/**
 * 目标成本利润率反推建议价(CNY)
 * profit = price×(1−佣金率) − 配送 − 电子服务费 − 采购 = r × 采购
 * → price = (采购×(1+r) + 配送 + 电子服务费) / (1−佣金率)
 * OGL 时配送费与电子服务费都取决于申报价值(=建议价本身),按价值档迭代求解
 * (带宽,1-2 次收敛,上限 6 次)。电子服务费为 2%、15~200 卢布封顶,线性且单调,迭代稳定。
 * 汇率缺失时电子服务费不扣(与 estimateProfit 一致),结果为旧口径。
 * @param {object} p
 * @param {number} p.purchaseCny 单件采购价(CNY,必填)
 * @param {number} p.weightG 重量(g,必填;无重量无法估算配送)
 * @param {number} p.targetRate 目标成本利润率(如 0.4 = 40%)
 * @param {number} [p.commissionRate]
 * @param {string} [p.deliveryMethodName]
 * @param {string} [p.tplIntegrationType] 价格管理默认传 'ozon_outsourced' 强制 OGL
 * @param {number|null} [p.rubCnyRate] RUB→CNY 汇率(1 RUB = rate CNY)
 * @param {boolean} [p.includeVat] VAT 口径:VAT=售价×22%,成本=采购+VAT;
 *   目标利润率分母含 VAT,反推分母 = 1 − 22% − 佣金率 − 22%×r
 * @returns {number|null} 建议价(CNY,保留2位);参数缺失/无解返回 null
 */
export function suggestPrice({
  purchaseCny,
  weightG,
  targetRate,
  commissionRate = DEFAULT_COMMISSION_RATE,
  deliveryMethodName,
  tplIntegrationType,
  rubCnyRate = null,
  includeVat = false,
}) {
  const purchase = Number(purchaseCny);
  const w = Number(weightG);
  const r = Number(targetRate);
  if (!Number.isFinite(purchase) || purchase <= 0) return null;
  if (!Number.isFinite(w) || w <= 0) return null;
  if (!Number.isFinite(r)) return null;
  // VAT 口径:利润 = (1-v-c)P − 配送 − 电子费 − 采购;目标利润 = r×(采购+vP)
  // => P[(1-v-c) − v×r] = 采购×(1+r) + 配送 + 电子费
  const denom = includeVat
    ? 1 - VAT_RATE - commissionRate - VAT_RATE * r
    : 1 - commissionRate;
  if (!(denom > 1e-9)) return null;
  const ogl = isOglDelivery(deliveryMethodName, tplIntegrationType);
  const serviceFeeFor = (price) =>
    ogl ? estimateOglElectronicFeeCny({ valueCny: price, rubCnyRate }) : null;

  if (ogl) {
    // 初值用 ABT 公式,再按建议价落档迭代(配送+电子服务费)
    let price = (purchase * (1 + r) + (DELIVERY_BASE_CNY + DELIVERY_PER_G_CNY * w)) / denom;
    for (let i = 0; i < 6; i++) {
      const { deliveryCny } = estimateOglFreight({ valueCny: price, weightG: w });
      // 越界(高价值/超重)回退 ABT,但仍需计入电子服务费
      const delivery = deliveryCny != null ? deliveryCny : DELIVERY_BASE_CNY + DELIVERY_PER_G_CNY * w;
      const next = (purchase * (1 + r) + delivery + (serviceFeeFor(price) || 0)) / denom;
      if (Math.abs(next - price) < 0.005) {
        price = next;
        break;
      }
      price = next;
    }
    return round2(price);
  }

  const delivery = DELIVERY_BASE_CNY + DELIVERY_PER_G_CNY * w;
  return round2((purchase * (1 + r) + delivery) / denom);
}