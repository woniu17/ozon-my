// 利润/建议价公式单测(2026-12-14,统一价格/利润口径)
// 运行:node --test erp-backend-lite/test/unit/profit-estimator.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateProfit, suggestPrice } from '../../src/services/profit-estimator.js';
import { estimateOglElectronicFeeCny } from '../../src/services/ogl-freight.js';

const near = (actual, expected, eps = 0.011) =>
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${expected}, got ${actual}`);

test('非 OGL 预估保持旧口径(ABT 线性,无电子服务费)', () => {
  const r = estimateProfit({ amountCny: 100, purchaseCny: 30, weightG: 200 });
  near(r.commission, 16);
  near(r.delivery, 8.99);
  assert.equal(r.serviceFee, null);
  near(r.escrow, 75.01);
  near(r.profit, 45.01);
  near(r.profitRateCost, 150.03);
  near(r.profitRateSale, 45.01);
});

test('OGL 预估扣电子服务费(2%,15~200₽)', () => {
  // 100 CNY / 0.08 = 1250₽;2% = 25₽ → 2 CNY
  const r = estimateProfit({
    amountCny: 100,
    purchaseCny: 30,
    weightG: 200,
    tplIntegrationType: 'ozon_outsourced',
    rubCnyRate: 0.08,
  });
  near(r.delivery, 7.84); // Extra Small: 2.90 + 0.0247×200
  near(r.serviceFee, 2);
  near(r.escrow, 74.16);
  near(r.profit, 44.16);
});

test('OGL 汇率缺失时不扣电子服务费', () => {
  const r = estimateProfit({
    amountCny: 100,
    purchaseCny: 30,
    weightG: 200,
    tplIntegrationType: 'ozon_outsourced',
  });
  assert.equal(r.serviceFee, null);
  near(r.escrow, 76.16);
  near(r.profit, 46.16);
});

test('建议价往返:按建议价计算的成本利润率与目标一致', () => {
  const purchase = 30;
  const weightG = 200;
  const targetRate = 0.4;
  const rubCnyRate = 0.08;
  const suggested = suggestPrice({
    purchaseCny: purchase,
    weightG,
    targetRate,
    tplIntegrationType: 'ozon_outsourced',
    rubCnyRate,
  });
  assert.ok(suggested > 0);
  const r = estimateProfit({
    amountCny: suggested,
    purchaseCny: purchase,
    weightG,
    tplIntegrationType: 'ozon_outsourced',
    rubCnyRate,
  });
  // 建议价保留 2 位 + 逐项四舍五入,允许 0.1 元误差
  near(r.profit, purchase * targetRate, 0.1);
});

test('电子服务费上下限', () => {
  // 20 CNY / 0.08 = 250₽;2% = 5₽ → 下限 15₽ = 1.2 CNY
  near(estimateOglElectronicFeeCny({ valueCny: 20, rubCnyRate: 0.08 }), 1.2);
  // 10000 CNY / 0.08 = 125000₽;2% = 2500₽ → 上限 200₽ = 16 CNY
  near(estimateOglElectronicFeeCny({ valueCny: 10000, rubCnyRate: 0.08 }), 16);
});

test('VAT 口径建议价往返:含税成本利润率与目标一致', () => {
  const purchase = 30;
  const weightG = 200;
  const targetRate = 0.4;
  const rubCnyRate = 0.08;
  const suggested = suggestPrice({
    purchaseCny: purchase,
    weightG,
    targetRate,
    tplIntegrationType: 'ozon_outsourced',
    rubCnyRate,
    includeVat: true,
  });
  assert.ok(suggested > 0);
  const vat = Math.round(suggested * 0.22 * 100) / 100;
  const costWithVat = purchase + vat;
  const r = estimateProfit({
    amountCny: suggested,
    purchaseCny: purchase,
    weightG,
    tplIntegrationType: 'ozon_outsourced',
    rubCnyRate,
  });
  const profit = r.profit - vat;
  const rate = profit / costWithVat;
  assert.ok(Math.abs(rate - targetRate) < 0.01, `expected ~${targetRate}, got ${rate}`);
});

test('VAT 口径目标率过高(分母<=0)返回 null', () => {
  const r = suggestPrice({
    purchaseCny: 30,
    weightG: 200,
    targetRate: 2.9,
    tplIntegrationType: 'ozon_outsourced',
    rubCnyRate: 0.08,
    includeVat: true,
  });
  assert.equal(r, null);
});

test('OGL 越界回退 ABT,但电子服务费仍扣', () => {
  const r = estimateProfit({
    amountCny: 30000, // > 22525 上限
    purchaseCny: 1000,
    weightG: 200,
    tplIntegrationType: 'ozon_outsourced',
    rubCnyRate: 0.08,
  });
  near(r.delivery, 8.99);
  near(r.serviceFee, 16); // 上限 200₽
  near(r.profit, 30000 - 4800 - 8.99 - 16 - 1000);
});
