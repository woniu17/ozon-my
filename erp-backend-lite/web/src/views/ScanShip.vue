<script setup>
// 扫描打单(2026-09,设计文档: docs/扫描打单-功能设计.md;2026-11 纠正:仅针对「待打单」)
// 打单场景:扫采购快递单号/采购单号/Ozon单号 → 全局搜索定位包裹 → 录入实物重量
// → wait_stick(待打单)称重打单:打印面单后进入待发运(wait_dispatch),交运在订单处理/发运管理进行
//   待发运及之后状态(待发运/交运中/集运中/已签收/已成功)均可重打面单(缓存秒出,不改状态)
// 键盘流:扫描框 Enter=搜索 → 重量框 Enter=打单 → 终态自动回焦扫描框(扫码枪零鼠标作业)
// 2026-09-15:商品/采购信息下方公式化展示订单金额+利润计算过程(估/实+销售/成本利润率),
//            打单后按称重重算利润;打单记录列表可滚动
// 2026-09-22:任意状态均可人工更正重量(利润随之重估);产品行新增"单价调整"折叠块(口径同订单处理采购弹窗)
import { ref, reactive, computed, watch, onMounted, onUnmounted, nextTick } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import {
  getOrderList, getOrderDetail, scanShipSubmit, correctShipWeight, getScanShipRecords, fetchPackageLabel, markPrinted, shipPackage,
} from '../api/order-process.js';
import { pickLabelPrinter, printLabelImage, getAllPrinters, parsePrinter, encodePrinter } from '../api/print-agent.js';
import { getSkusInfo, setSkuCustoms, updatePrice, previewPricing } from '../api/price-manage.js';
import { useToast } from '../components/useToast.js';
import { useConfirmStore } from '../stores/confirm.js';

const { show } = useToast();
const confirmStore = useConfirmStore();
const router = useRouter();
const route = useRoute();
// 扫描打单页(/scan-ship)固定「打单」模式;独立「扫描入库」页(/scan-stock)固定入库模式,连扫自动入库
const isStockPage = computed(() => route.path === '/scan-stock');

// ── 扫描输入 ─────────────────────────────────────────────
const scanForm = reactive({ keyword: '', mode: 'ss' }); // mode: 'ss'模糊(默认,防拼单逗号拼接漏单) | 'eq'精确
const scanInputRef = ref(null);
const searching = ref(false);
const results = ref([]);          // 全局搜索命中的包裹(快照)
const selectedId = ref(0);        // 当前选中卡片(多结果时唯一可操作的卡)
const printingPkgId = ref(0);     // 打印互斥(与 OrderProcess printingId 同模式)
const shippingPkgId = ref(0);       // 入库互斥(与 OrderProcess shippingPkgId 同模式)
const retryPkgIds = ref(new Set()); // 重量已保存但打印失败的包裹(重试只走打印+流转)
const retryWeights = reactive({});  // pkgId → 已保存重量 g(重试成功后回填卡片,避免残留搜索时的旧重量)
const agentOnline = ref(null);    // 本机菜鸟组件:null=探测中 true/false
const serverOnline = ref(null);   // 服务器转发组件:null=探测中 true/false
const printers = ref([]);         // 本机组件枚举的打印机名列表
const defaultPrinter = ref('');   // 本机组件默认打印机
const serverPrinters = ref([]);   // 服务器组件枚举的打印机名列表
const serverDefaultPrinter = ref(''); // 服务器组件默认打印机
const selectedPrinter = ref('');  // 当前指定打印机(编码 local:/server:),''=自动(localStorage 记忆)
const weightEls = {};             // 动态 ref:重量输入框(pkgId → el)
const correctEls = {};            // 动态 ref:更正重量输入框(pkgId → el)

// 结果横幅(aria-live 播报;内容保留至下一次搜索)
const banner = reactive({ type: '', text: '' }); // type: 'ok'|'err'|'info'

// 重量输入值与错误(pkgId → string / error message)
const weightValues = reactive({});
const weightErrors = reactive({});

// ── 更正重量(人工修正打单重量,利润随之重算;2026-09-22 起任意状态可用)──
const correct = reactive({ pkgId: 0, value: '', err: '', saving: false });

// ── 单价调整(2026-09-22,口径同 OrderProcess 采购弹窗;调整该 SKU 上架价,只影响后续新订单)──
// 2026-10-27:单件调价默认 OGL 分档费率(与价格管理一致),配送费=固定费+每克×重量
const PM_TARGET_RATES = [50, 60, 70, 80, 90, 100, 110, 120, 140, 160, 180, 200]; // 目标成本利润率选项(%,与H5对齐)
const PM_DEFAULT_RATE = 100;        // 默认选中 100%
const skuPricing = ref({});          // sku → 价格管理 skus-info 行(现价/weightG/inCache/hasProductId)
const poCmpExpanded = reactive({});  // 单价调整折叠展开(pkgId:sku → bool,默认展开;点击可收起)
const poRateChoice = reactive({});   // 每行目标率(sku → 40~90,未选默认 50)
const adjustingSku = ref('');

// ── 打单记录(右侧栏,仅 /scan-ship 显示)────────────────────
const RECORD_TABS = [
  { key: 'today', label: '今日' },
  { key: 'yesterday', label: '昨日' },
];
const records = reactive({
  tab: 'today',
  loading: false,
  rows: [],
  total: 0,
  pageSize: 500, // 不分页:一次拉全量,列表内部滚动浏览
});

// ── 本次扫描入库记录(右侧栏,仅 /scan-stock 独立页显示,会话内有效)──
const stockRecords = reactive({ rows: [] });
function addStockRecord(postingNumber, result, ok = true) {
  stockRecords.rows.unshift({
    postingNumber: postingNumber || '',
    result,
    ok,
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
  });
}

// ── 展示工具(对齐 OrderProcess)──────────────────────────
// 点击复制到剪贴板(货件号/SKU/OfferID)
async function copyText(val, label) {
  if (val == null || val === '') return;
  const s = String(val);
  try {
    await navigator.clipboard.writeText(s);
    show(`${label}已复制:${s}`, 'success');
  } catch {
    // 降级:http 环境无 clipboard API
    const ta = document.createElement('textarea');
    ta.value = s;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    show(`${label}已复制:${s}`, 'success');
  }
}

const PLATFORMS = [
  { value: 'other', label: '手工(其他)' },
  { value: '1688', label: '1688' },
  { value: 'yangkeduo', label: '拼多多' },
  { value: 'taobao', label: '淘宝' },
];
const OPERATE_LABELS = {
  wait_process: { label: '待采购', cls: 'tag-warn' },
  wait_stock: { label: '待入库', cls: 'tag-info' },
  wait_stick: { label: '待打单', cls: 'tag-info' },
  wait_dispatch: { label: '待发运', cls: 'tag-info' },
  dispatching: { label: '交运中', cls: 'tag-info' },
  delivering: { label: '集运中', cls: 'tag-ok' },
  signed: { label: '已签收', cls: 'tag-ok' },
  settled: { label: '已成功', cls: 'tag-ok' },
  returned: { label: '已退货', cls: 'tag-warn' },
  cancelled: { label: '已取消', cls: 'tag-err' },
};
const WEIGHT_SOURCE_LABELS = { ship: '打单称重', miaoshou: '订单称重', system: '系统维护', ozon: 'Ozon后台同步' };

/** 采购商品详情页链接(对齐 OrderProcess:平台 + 商品ID 拼 URL;ID 缺失/非数字返回空) */
function goodsDetailUrl(platform, goodsId) {
  const id = String(goodsId || '').trim();
  if (!id || !/^\d+$/.test(id)) return '';
  if (platform === '1688') return `https://detail.1688.com/offer/${id}.html`;
  if (platform === 'yangkeduo') return `https://mobile.yangkeduo.com/goods.html?goods_id=${id}`;
  if (platform === 'taobao') return `https://item.taobao.com/item.htm?id=${id}`;
  return '';
}

/** 采购订单详情页链接(平台 + 采购单号拼 URL;单号缺失返回空) */
function orderDetailUrl(platform, purchaseSn) {
  const sn = String(purchaseSn || '').trim();
  if (!sn) return '';
  if (platform === '1688') return `https://air.1688.com/app/ctf-page/trade-order-list/buyer-order-list.html?word=${encodeURIComponent(sn)}`;
  if (platform === 'yangkeduo') return `https://mobile.yangkeduo.com/order.html?order_sn=${encodeURIComponent(sn)}`;
  return '';
}

function platformLabel(p) {
  return PLATFORMS.find((x) => x.value === p)?.label || p || '—';
}
function fmtMoney(n) {
  if (n == null) return '—';
  return '¥' + Number(n).toFixed(2);
}
// 利润率格式化:null 返回 —;后端 computeProfit 已 ×10000/100 转为百分数(如 23.45)
function fmtRate(n) {
  if (n == null) return '—';
  return Number(n).toFixed(2) + '%';
}

// ── 利润(2026-09):数据源 /list 注入的 pkg.profit(后端 computeProfit 双口径)──
// 估/实标记与 OrderProcess 金额列同源:estimated=false 真实应计,否则预估
function profitEstimated(pkg) {
  return pkg.profit ? pkg.profit.estimated !== false : true;
}

// 打单/更正重量后,从服务端重新拉取该包裹利润(2026-12-14:不再本地重算,避免漏服务费)
async function refreshPkgProfit(pkg) {
  try {
    const detail = await getOrderDetail(pkg.id);
    const fresh = detail?.package || null;
    if (fresh?.profit) {
      pkg.profit = fresh.profit;
      pkg.weightG = fresh.weightG;
      pkg.weightSource = fresh.weightSource;
      pkg.orderAmount = fresh.orderAmount ?? pkg.orderAmount;
      pkg.totalPurchaseAmount = fresh.totalPurchaseAmount ?? pkg.totalPurchaseAmount;
    }
  } catch (e) {
    console.warn('[scan-ship] refresh detail failed', e);
  }
  // 单价调整的建议价依赖最新重量 → 刷新全部结果行的定价信息与预览
  // (不能只传当前包裹 SKU,否则会把其他结果卡的定价信息清空)
  const skus = [...new Set(results.value.flatMap((p) => (p.items || []).map((it) => it.sku)).filter(Boolean))];
  if (skus.length) await loadSkuPricing(skus);
}

// 利润计算过程(公式化展示,口径对齐后端 computeProfit):
//   预估口径:利润(估) = 订单金额 − 佣金(订单×16%) − 国际配送 − 电子服务费 − 采购
//   真实口径:利润(实) = 打款(应计净额) − 采购
//   已取消/已退货:利润 = −采购(无销售收入/货款全额扣回)
function profitCalc(pkg) {
  const n2 = (n) => (n == null ? '—' : Number(n).toFixed(2));
  const p = pkg.profit;
  const orderAmount = Number(pkg.orderAmount) || 0;
  const purchase = Number(pkg.totalPurchaseAmount) || 0;
  if (!p) return { estimated: true, main: '利润:—(无计算数据)', rates: null };
  const saleRate = orderAmount > 0
    ? `销售利润率 = ${n2(p.profit)} ÷ ${n2(orderAmount)} = ${fmtRate(p.profitRateSale)}`
    : '销售利润率 = —(无订单金额)';
  const costRate = purchase > 0
    ? `成本利润率 = ${n2(p.profit)} ÷ ${n2(purchase)} = ${fmtRate(p.profitRateCost)}`
    : '成本利润率 = —(无采购金额)';
  if (p.estimated === false) {
    return {
      estimated: false,
      main: `利润(实) = 打款 ${n2(p.escrow)} − 采购 ${n2(purchase)} = ${fmtMoney(p.profit)}`,
      rates: `${saleRate} · ${costRate}`,
    };
  }
  if (p.cancelled) {
    return { estimated: true, main: `利润 = −采购 ${n2(purchase)} = ${fmtMoney(p.profit)}(已取消,无销售收入)`, rates: null };
  }
  if (p.returned) {
    return { estimated: true, main: `利润 = −采购 ${n2(purchase)} = ${fmtMoney(p.profit)}(已退货,货款被全额扣回)`, rates: null };
  }
  // 2026-11-16:OGL 电子服务费(2%,15~200 卢布)
  const feeText = p.serviceFee != null && p.serviceFee > 0 ? ` − 电子服务费 ${n2(p.serviceFee)}(2%,15~200₽)` : '';
  if (p.delivery != null) {
    return {
      estimated: true,
      main: `利润(估) = 订单 ${n2(orderAmount)} − 佣金 ${n2(p.commission)}(订单×16%) − 国际配送 ${n2(p.delivery)}${p.deliveryGroup ? `(${p.deliveryGroup})` : ''}${feeText} − 采购 ${n2(purchase)} = ${fmtMoney(p.profit)}`,
      rates: `${saleRate} · ${costRate}`,
    };
  }
  return {
    estimated: true,
    main: `利润(估) = 订单 ${n2(orderAmount)} − 佣金 ${n2(p.commission)}(订单×16%,配送隐含)${feeText} − 采购 ${n2(purchase)} = ${fmtMoney(p.profit)}(无重量,配送未单独估算)`,
    rates: `${saleRate} · ${costRate}`,
  };
}
// ── OGL 运费/拆包分析展示(2026-11,对齐订单处理页):三种结论——拆包省钱 / 整件更省 / 不可拆只展示整件 ──
// 拆包是否省钱:后端 saving 与 saveCny 同源,这里再防御一次(saveCny<=0 视为不省)
function isSplitSaving(sa) {
  return !!sa && sa.saving === true && (sa.saveCny || 0) > 0;
}
// 2026-11-13:整件与拆包后各包裹同属一个等级(如都"超轻小件")时,拆包无运费差异,提示简洁"不拆单"
function splitSameGroup(sa) {
  if (!sa || !sa.splitEligible || !sa.whole?.groupName) return false;
  const pkgs = sa.best?.packages || [];
  if (!pkgs.length) return false;
  return pkgs.every((p) => p.groupName === sa.whole.groupName);
}
function splitAnalysisCls(pkg) {
  const sa = pkg.splitAnalysis;
  if (!sa) return '';
  if (!sa.splitEligible || splitSameGroup(sa)) return 'split-save-info';
  return isSplitSaving(sa) ? 'split-save-save' : 'split-save-worse';
}
function splitAnalysisLabel(pkg) {
  const sa = pkg.splitAnalysis;
  if (!sa) return '';
  if (!sa.splitEligible) return '整件OGL';
  if (splitSameGroup(sa)) return '不拆单';
  if (isSplitSaving(sa)) return sa.operable ? '💡拆包省钱' : '拆包省钱';
  return '整件更省';
}
function splitAnalysisText(pkg) {
  const sa = pkg.splitAnalysis;
  if (!sa) return '';
  if (!sa.splitEligible) return fmtMoney(sa.whole?.totalCny ?? sa.whole?.deliveryCny);
  if (splitSameGroup(sa)) return '整件与拆单同属一等级';
  if (isSplitSaving(sa)) return `拆${sa.packagesCount}包省 ${fmtMoney(sa.saveCny)}`;
  return `拆${sa.packagesCount}包贵 ${fmtMoney(Math.abs(sa.saveCny || 0))}`;
}
// OGL 费用悬浮:整件/拆包完整公式(运费+电子服务费) + 结论 + 是否仍可操作
function splitAnalysisTitle(pkg) {
  const sa = pkg.splitAnalysis;
  if (!sa?.applicable) return '';
  // 2026-11-13:同等级时简洁提示;2026-11-26 补电子服务费差异(按货件收取)
  if (splitSameGroup(sa)) {
    const diff = (sa.best?.serviceFeeCny ?? 0) - (sa.whole?.serviceFeeCny ?? 0);
    const feeNote = diff > 0 ? `;拆包需多付电子服务费 ${fmtMoney(diff)}(${sa.packagesCount}份 vs 1份)` : '';
    return `整件与拆单同属「${sa.whole.groupName}」等级,运费无差异${feeNote},建议不拆单。`;
  }
  const lines = [];
  lines.push(`不拆(整件 ${sa.whole.groupName}): ${sa.whole.formula}`);
  if (sa.whole.serviceFeeFormula) lines.push(`　${sa.whole.serviceFeeFormula}`);
  if (sa.whole.totalFormula) lines.push(`　${sa.whole.totalFormula}`);
  if (sa.splitEligible) {
    lines.push(`拆 ${sa.packagesCount} 包: ${sa.formula}`);
    if (sa.serviceFeeFormula) lines.push(`　${sa.serviceFeeFormula}`);
    if (sa.totalFormula) lines.push(`　${sa.totalFormula}`);
    lines.push(isSplitSaving(sa)
      ? `可省 ${fmtMoney(sa.saveCny)},建议拆包`
      : `拆包反而贵 ${fmtMoney(Math.abs(sa.saveCny || 0))},建议整件发出`);
    lines.push(sa.operable ? '当前状态仍可拆包(发货前)' : '已发货/交运,无法再拆(仅参考)');
  } else {
    lines.push(sa.reason === 'single_unit' ? '单件订单,无拆包空间'
      : sa.reason === 'multi_sku' ? '多 SKU 订单,暂不分析拆包'
      : sa.reason === 'too_many_units' ? '件数过多,暂不分析拆包' : '');
  }
  return lines.filter(Boolean).join('\n');
}
// 完整拆单建议结论(OGL 合计 = 运费 + 电子服务费)
function splitPanelConclusion(pkg) {
  const sa = pkg.splitAnalysis;
  if (!sa?.splitEligible) return '';
  if (splitSameGroup(sa)) {
    const diff = (sa.best?.serviceFeeCny ?? 0) - (sa.whole?.serviceFeeCny ?? 0);
    return diff > 0
      ? `整件与拆单同属「${sa.whole.groupName}」等级,运费无差异;拆包需多付电子服务费 ${fmtMoney(diff)},建议不拆单。`
      : `整件与拆单同属「${sa.whole.groupName}」等级,运费无差异,建议不拆单。`;
  }
  if (isSplitSaving(sa)) return `按 OGL 合计(运费+电子服务费)比较,拆包可省 ${fmtMoney(sa.saveCny)},建议拆包。`;
  return `按 OGL 合计(运费+电子服务费)比较,拆包反而贵 ${fmtMoney(Math.abs(sa.saveCny || 0))},建议整件发出。`;
}
// 不可拆原因(整件费用已在上方展示)
function splitPanelReason(pkg) {
  const sa = pkg.splitAnalysis;
  const map = {
    multi_sku: '多 SKU 订单,暂不分析拆包;以上为整件 OGL 费用。',
    too_many_units: '件数过多,暂不分析拆包;以上为整件 OGL 费用。',
    no_unit_price: '缺少单件申报价值,无法枚举拆包;以上为整件 OGL 费用。',
  };
  return map[sa?.reason] || '暂无法拆包;以上为整件 OGL 费用。';
}
function fmtTime(t) {
  if (!t) return '—';
  const d = new Date(t);
  if (isNaN(d.getTime())) return t;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
// ── 最迟交运时间与剩余时间(2026-09-17,数据源 op_package.last_delivery_at 冗余自 Ozon shipment_date)──
// 颜色分级:已超时=红加粗 / <24h=红 / <48h=橙 / 其余默认灰
function shipRemainCls(pkg) {
  if (!pkg.lastDeliveryAt) return '';
  const t = new Date(pkg.lastDeliveryAt).getTime();
  if (isNaN(t)) return '';
  const ms = t - Date.now();
  if (ms <= 0) return 'remain-over';
  if (ms < 24 * 3600 * 1000) return 'remain-urg';
  if (ms < 48 * 3600 * 1000) return 'remain-warn';
  return '';
}
function fmtRemain(pkg) {
  if (!pkg.lastDeliveryAt) return '';
  const t = new Date(pkg.lastDeliveryAt).getTime();
  if (isNaN(t)) return '';
  const diff = t - Date.now();
  const neg = diff < 0;
  let s = Math.floor(Math.abs(diff) / 1000);
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60);
  const body = d > 0 ? `${d}天${h}小时` : h > 0 ? `${h}小时${m}分` : `${m}分`;
  return neg ? `已超时${body}` : `剩${body}`;
}
// 2026-11-16:已进入集运中及之后状态(集运中/已签收/已成功),不再受最迟交运期限约束,
// 改为展示集运时间,避免已集运订单仍显示"已超时"红色倒计时造成误导。
const SHIPPED_STAGES = ['delivering', 'signed', 'settled'];
function isShippedStage(pkg) {
  if (!pkg) return false;
  return SHIPPED_STAGES.includes(pkg.operateStatus) || ['delivering', 'delivered'].includes(pkg.ozonStatus);
}
// 采购商品数量合计(items_json 各商品 number 求和;无明细返回 0)
function poGoodsCount(l) {
  return (l.items || []).reduce((s, i) => s + Number(i.number || i.num || 1), 0);
}
// 标签配色(2026-09-17):与订单处理页同口径——标签名 hash 稳定分配 tag-c0~7,同名永远同色
function tagColorClass(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return 'tag-c' + (h % 8);
}
function operateTag(pkg) {
  return OPERATE_LABELS[pkg.operateStatus] || { label: pkg.operateStatus, cls: 'tag-mute' };
}
// 卡片是否可操作(快照预判;submit 时服务端权威二次校验)
// 2026-11:扫描打单仅针对待打单(wait_stick),称重打单→待发运;待发运交运请到订单处理/发运管理
//         2026-10-23:解除搁置订单限制,允许打单(前端二次弹窗确认,保持搁置标记)
function canShipCard(pkg) {
  return pkg.operateStatus === 'wait_stick';
}
// 待打单之后状态卡片可重打面单(2026-11:待发运起全部开放;缓存秒出,不改状态)
// 待发运/交运中/集运中/已签收/已成功 均可重新打印面单
function canReprintCard(pkg) {
  return pkg.operateStatus === 'wait_dispatch' || pkg.operateStatus === 'dispatching'
    || pkg.operateStatus === 'delivering' || pkg.operateStatus === 'signed'
    || pkg.operateStatus === 'settled';
}
// 待入库卡片可「入库」(同 OrderProcess 行按钮口径;2026-11 必须采购后才可入库):
// Ozon awaiting_packaging 可直接 ship;awaiting_registration/awaiting_deliver 已在 Ozon 后台流转,后端幂等返回已入库并推进本地
// 2026-10-23:解除搁置订单限制,允许入库(前端二次弹窗确认,保持搁置标记)
const STOCKABLE_OZON_STATUSES = ['awaiting_packaging', 'awaiting_registration', 'awaiting_deliver'];
function canShipPkg(pkg) {
  return pkg.operateStatus === 'wait_stock' && STOCKABLE_OZON_STATUSES.includes(pkg.ozonStatus) && !!pkg.id;
}
// 非可操作卡片的拦截原因(置灰卡 + 横幅文案同源;仅 wait_stick 可操作,其余状态进入此分支)
function blockReason(pkg) {
  if (pkg.isIgnored) return '已搁置';
  switch (pkg.operateStatus) {
    case 'wait_process': return '待采购(未采购)';
    case 'wait_stock': return '待入库';
    case 'wait_dispatch': return '待发运';
    case 'dispatching': return '交运中';
    case 'delivering': return '集运中';
    case 'signed': return '已签收';
    case 'settled': return '已成功';
    case 'cancelled': return '订单已取消';
    default: return pkg.operateStatus;
  }
}
// 重量校验提示等见 onSubmitShip;输入框不带参考文案(强制人工读秤)

// ── 搜索 ─────────────────────────────────────────────────
async function doSearch() {
  const kw = scanForm.keyword.trim();
  if (!kw || searching.value) return;
  searching.value = true;
  results.value = [];
  selectedId.value = 0;
  retryPkgIds.value = new Set();
  Object.keys(retryWeights).forEach((k) => delete retryWeights[k]);
  banner.type = 'info';
  banner.text = '搜索中…';
  try {
    // 复用 /list 全局搜索(跨所有状态,7 类字段:Ozon单号/包裹号/包裹物流号/offer_id/SKU/采购单号/采购物流单号)
    const data = await getOrderList({
      tab: 'all',
      globalKeyword: kw,
      globalMode: scanForm.mode,
      page: 1,
      pageSize: 50,
    });
    results.value = data?.packages || [];
    // 加载结果涉及 SKU 的定价信息(单价调整对比用;一次接口,sku 去重)
    loadSkuPricing([...new Set(results.value.flatMap((p) => (p.items || []).map((it) => it.sku).filter(Boolean)))]);
    const n = results.value.length;
    // 入库模式(2026-10-27):扫到待入库订单自动入库,实现连扫
    // 单件商品直接入库,多件弹窗二次确认;无待入库订单时回落普通搜索/卡片操作
    if (isStockPage.value) {
      const stockPkgs = results.value.filter((p) => canShipPkg(p));
      if (stockPkgs.length === 1) {
        const sp = stockPkgs[0];
        banner.type = 'info';
        banner.text = `命中待入库订单 ${sp.postingNumber},正在入库…`;
        await onShipPackage(sp);
        banner.text = '';
        return;
      }
      if (stockPkgs.length > 1) {
        banner.type = 'info';
        banner.text = `命中 ${n} 个包裹,其中 ${stockPkgs.length} 个待入库,请选择要入库的订单`;
        if (isStockPage.value) addStockRecord('', `命中 ${stockPkgs.length} 个待入库订单,需手动选择`, false);
        focusScan();
        return;
      }
      if (n === 0) {
        if (isStockPage.value) addStockRecord(kw, '未找到订单', false);
      } else if (n === 1 && isStockPage.value) {
        const p = results.value[0];
        addStockRecord(p.postingNumber, `非待入库状态(${p.ozonStatus || p.operateStatus || '未知'})`, false);
      }
    }
    if (n === 0) {
      banner.text = `未找到匹配订单「${kw}」`;
      focusScan();
    } else if (n === 1) {
      selectCard(results.value[0]);
      banner.text = '';
    } else {
      // 多结果(拼单场景):需人工选卡
      banner.type = 'info';
      banner.text = `命中 ${n} 个包裹,请选择要打单的订单`;
      focusScan();
    }
  } catch (err) {
    banner.type = 'err';
    banner.text = err.message || String(err);
    focusScan();
  } finally {
    searching.value = false;
  }
}

function selectCard(pkg) {
  if (!canShipCard(pkg)) return;
  selectedId.value = pkg.id;
  banner.type = '';
  banner.text = '';
  nextTick(() => weightEls[pkg.id]?.focus());
}

function focusScan() {
  nextTick(() => {
    scanInputRef.value?.focus();
    scanInputRef.value?.select();
  });
}

function onScanKeydown(e) {
  if (e.key === 'Escape') {
    scanForm.keyword = '';
    results.value = [];
    selectedId.value = 0;
    banner.type = '';
    banner.text = '';
  }
}

// ── 入库(2026-10-13,同 OrderProcess 行按钮)──────────────
// 扫到未入库(awaiting_packaging)的订单可直接向 Ozon 确认货件,无需跳转订单处理页
async function onShipPackage(pkg) {
  if (shippingPkgId.value) return;
  // 搁置订单二次确认(2026-10-23):已搁置先确认再操作(保持搁置标记)
  if (pkg.isIgnored) {
    const okIgnored = await confirmStore.ask({
      title: '搁置订单操作确认',
      message: '该订单当前为【已搁置】状态，确认继续入库吗？',
      confirmText: '确认操作',
    });
    if (!okIgnored) {
      if (isStockPage.value) addStockRecord(pkg.postingNumber, '已搁置,取消入库', false);
      return;
    }
  }
  // 单件商品(总数量=1)直接入库,两件以上弹窗确认(与 OrderProcess 同口径)
  const totalQty = (pkg.items || []).reduce((s, it) => s + (Number(it.quantity) || 0), 0);
  if (totalQty > 1) {
    const ok = await confirmStore.ask({
      message: `确认入库 ${pkg.postingNumber}?\n该货件共 ${totalQty} 件商品,将向 Ozon 确认全部商品为一个货件(不拆分),之后可打印面单。`,
      confirmText: '入库',
    });
    if (!ok) {
      if (isStockPage.value) addStockRecord(pkg.postingNumber, `多件(${totalQty}),用户取消`, false);
      return;
    }
  }
  shippingPkgId.value = pkg.id;
  try {
    const r = await shipPackage(pkg.id);
    // 本地回填 Ozon 状态,「入库」按钮随之隐藏(等待自动同步校准亦可)
    if (r.ozonStatus) pkg.ozonStatus = r.ozonStatus;
    if (r.operateStatus) pkg.operateStatus = r.operateStatus;
    if (r.pending) {
      show(`入库指令已提交:${pkg.postingNumber} Ozon 状态变更中(通常数十秒内),可继续扫描`, 'success');
      if (!r.ozonStatus) pkg.ozonStatus = 'awaiting_registration';
      if (isStockPage.value) addStockRecord(pkg.postingNumber, '入库指令已提交');
    } else if (r.alreadyShipped) {
      show(`该订单已入库过(Ozon 状态 ${r.ozonStatus || ''}),无需重复操作`, 'success');
      if (isStockPage.value) addStockRecord(pkg.postingNumber, '已入库过');
    } else {
      show(`入库成功:${pkg.postingNumber} 已确认货件(Ozon 状态 → ${r.ozonStatus || 'awaiting_registration'}),可打印面单`, 'success');
      if (isStockPage.value) addStockRecord(pkg.postingNumber, '入库成功');
    }
  } catch (err) {
    show(`入库失败:${err.message || String(err)}`, 'error');
    if (isStockPage.value) addStockRecord(pkg.postingNumber, `入库失败:${err.message || String(err)}`, false);
  } finally {
    shippingPkgId.value = 0;
    // 连扫:入库处理完自动回焦扫描框,继续扫下一单
    focusScan();
  }
}

// ── 打单提交(核心流程)──────────────────────────────────
// 提交重量 → 服务端权威状态校验 → canShip(待打单)时打印面单
// → 出纸后 markPrinted 流转:待打单→待发运(打单完成)
async function onSubmitShip(pkg) {
  if (printingPkgId.value) return;
  // 搁置订单二次确认(2026-10-23):已搁置先确认再操作(保持搁置标记)
  if (pkg.isIgnored) {
    const okIgnored = await confirmStore.ask({
      title: '搁置订单操作确认',
      message: '该订单当前为【已搁置】状态，确认继续打单吗？',
      confirmText: '确认操作',
    });
    if (!okIgnored) return;
  }
  // 前端重量校验(服务端 400 之外的即时反馈)
  const raw = String(weightValues[pkg.id] ?? '').trim();
  const g = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(g) || g < 1 || g > 50000) {
    weightErrors[pkg.id] = '重量须为 1~50000 的整数(克)';
    weightEls[pkg.id]?.focus();
    return;
  }
  weightErrors[pkg.id] = '';
  // 标签/备注二次确认(2026-10-27):订单带标签或备注时,打印前弹提示,避免漏看
  const hasTags = !!(pkg.tags && pkg.tags.length);
  const hasNote = !!(pkg.note && pkg.note.trim());
  if (hasTags || hasNote) {
    const infoLines = [];
    if (hasTags) infoLines.push(`标签:${pkg.tags.join(' / ')}`);
    if (hasNote) infoLines.push(`备注:${pkg.note}`);
    const okInfo = await confirmStore.ask({
      title: '订单标签/备注提醒',
      message: `包裹 ${pkg.postingNumber}\n${infoLines.join('\n')}\n\n确认打印面单并进入待发运吗?`,
      confirmText: '确认打单',
    });
    if (!okInfo) return;
  }
  printingPkgId.value = pkg.id;
  let submitted = false; // 重量是否已成功落库(区分 submit 失败与打印失败)
  try {
    // 1) 服务端权威校验(覆盖搜索后状态被同步任务/他端操作改变的场景)
    const r = await scanShipSubmit(pkg.id, g);
    if (!r.canShip) {
      // 非可扫描状态(非待打单):不打印不改状态,横幅提示原因
      banner.type = 'err';
      banner.text = r.message || `订单状态问题:${r.operateStatus}`;
      // 待打单之后(待发运/交运中/集运中/已签收/已成功):可选重打(缓存秒出,不改状态;搁置订单亦允许,2026-10-23)
      if (['wait_dispatch', 'dispatching', 'delivering', 'signed', 'settled'].includes(r.operateStatus)) {
        const ok = await confirmStore.ask({
          message: `包裹 ${pkg.postingNumber} 已交运(状态 ${r.operateStatus})。面单丢失或打花?重新打印面单(不改状态)`,
        });
        if (ok) await doPrint(pkg, { reprint: true });
      }
      focusScan();
      return;
    }
    submitted = true; // canShip=true → 重量已落库
    // 2) 打印面单 → 出纸后流转:待打单→待发运(打单完成)
    await doPrint(pkg, { reprint: false });
    banner.type = 'ok';
    banner.text = `✓ 已打单 ${pkg.postingNumber} · 重量 ${g}g · 面单已打印,进入待发运`;
    // 卡片就地流转(留作上下文,不消失)
    pkg.operateStatus = 'wait_dispatch';
    pkg.weightG = g;
    pkg.weightSource = 'ship';
    // 打单后从服务端刷新利润(含电子服务费)
    await refreshPkgProfit(pkg);
    retryPkgIds.value.delete(pkg.id);
    refreshRecords();
    focusScan();
  } catch (err) {
    const msg = err?.message || String(err);
    banner.type = 'err';
    if (submitted) {
      // 打印阶段失败:重量已保存,重试只走打印+流转(不再提交重量)
      retryPkgIds.value.add(pkg.id);
      retryWeights[pkg.id] = g;
      banner.text = `${msg}(重量 ${g}g 已保存,点击「重试打印」继续)`;
    } else {
      // submit 本身失败(网络/5xx):重量未保存,直接重按 Enter 走全流程
      banner.text = msg;
    }
    focusScan();
  } finally {
    printingPkgId.value = 0;
  }
}

// 拉面单 → 组件静默出纸;reprint=true 时不动状态(markPrinted 会流转待打单→待发运,重打禁止)
async function doPrint(pkg, { reprint }) {
  const blob = await fetchPackageLabel([pkg.id]);
  const printer = await pickLabelPrinter();
  await printLabelImage(blob, pkg.logisticsNo || String(pkg.id), printer, 76, { pageHm: 129, templateName: 'label-image-76x130.xml', storeName: pkg.storeName || '' });
  if (!reprint) {
    await markPrinted(pkg.id);
  } else {
    banner.type = 'ok';
    banner.text = `面单已重新打印(待发运及之后状态订单,状态不变)`;
  }
}

// 重试打印(重量已保存的场景):只走打印 + 流转
async function onRetryPrint(pkg) {
  if (printingPkgId.value) return;
  printingPkgId.value = pkg.id;
  try {
    await doPrint(pkg, { reprint: false });
    banner.type = 'ok';
    banner.text = `✓ 已打单 ${pkg.postingNumber} · 面单已打印,进入待发运`;
    pkg.operateStatus = 'wait_dispatch';
    // 回填已保存重量(卡片显示的仍是搜索时快照,不含提交的称重值)
    const savedG = retryWeights[pkg.id];
    if (savedG != null) {
      pkg.weightG = savedG;
      pkg.weightSource = 'ship';
      await refreshPkgProfit(pkg);
      delete retryWeights[pkg.id];
    }
    retryPkgIds.value.delete(pkg.id);
    refreshRecords();
    focusScan();
  } catch (err) {
    banner.type = 'err';
    banner.text = err?.message || String(err);
    focusScan();
  } finally {
    printingPkgId.value = 0;
  }
}

// 已交运及之后状态卡片的重打入口(拼单场景发完剩余卡片)
async function onReprint(pkg) {
  if (printingPkgId.value) return;
  const ok = await confirmStore.ask({
    message: `包裹 ${pkg.postingNumber} 当前状态 ${OPERATE_LABELS[pkg.operateStatus]?.label || pkg.operateStatus}。面单丢失或打花?重新打印面单(不改状态)`,
  });
  if (!ok) return;
  printingPkgId.value = pkg.id;
  try {
    await doPrint(pkg, { reprint: true });
    focusScan();
  } catch (err) {
    banner.type = 'err';
    banner.text = err?.message || String(err);
    focusScan();
  } finally {
    printingPkgId.value = 0;
  }
}

// ── 更正重量(任意状态:人工修正打单重量,利润随之重算)──
function onStartCorrect(pkg) {
  correct.pkgId = pkg.id;
  correct.value = pkg.weightG != null ? String(Math.floor(pkg.weightG)) : '';
  correct.err = '';
  nextTick(() => correctEls[pkg.id]?.focus());
}
function onCancelCorrect() {
  correct.pkgId = 0;
  correct.err = '';
}
async function onSubmitCorrect(pkg) {
  if (correct.saving) return;
  const raw = String(correct.value).trim();
  const g = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(g) || g < 1 || g > 50000) {
    correct.err = '重量须为 1~50000 的整数(克)';
    correctEls[pkg.id]?.focus();
    return;
  }
  correct.saving = true;
  try {
    await correctShipWeight(pkg.id, g);
    pkg.weightG = g;
    pkg.weightSource = 'ship';
    // 更正重量后从服务端刷新利润(含电子服务费)
    await refreshPkgProfit(pkg);
    banner.type = 'ok';
    banner.text = `✓ ${pkg.postingNumber} 重量已更正为 ${g}g`;
    correct.pkgId = 0;
    correct.err = '';
    refreshRecords();
  } catch (err) {
    correct.err = err?.message || String(err);
  } finally {
    correct.saving = false;
  }
}

// ── 单价调整(产品信息区,每个 SKU 折叠块,默认展开;调整的是 Ozon 上架价)──
function togglePoCmp(key) { poCmpExpanded[key] = !(poCmpExpanded[key] ?? true); }
async function loadSkuPricing(skus) {
  if (!skus?.length) { skuPricing.value = {}; return; }
  try {
    const list = await getSkusInfo(skus);
    const map = {};
    for (const r of list || []) map[r.sku] = r;
    skuPricing.value = map;
  } catch (e) {
    console.warn('[scan-ship] skus-info failed', e);
  }
  loadPricingPreview();
}

// ── 服务端统一预览(单价调整对比)──
// key = `${pkg.id}:${itemIndex}`;一次批量请求覆盖所有搜索结果,逐行可覆盖配送方式。
const pricingPreview = ref({});
let previewSeq = 0;
let previewTimer = null;

async function loadPricingPreview() {
  const entries = [];
  for (const pkg of results.value) {
    (pkg.items || []).forEach((it, idx) => {
      const qty = Number(it.quantity) || 0;
      const unitCost = qty > 0 ? (Number(it.purchaseAmount) || 0) / qty : 0;
      const info = skuPricing.value[it.sku] || null;
      const w = pkgUnitWeightG(pkg) ?? info?.weightG;
      entries.push({
        key: `${pkg.id}:${idx}`,
        body: {
          sku: it.sku || undefined,
          amountCny: Number(it.price) || 0,
          purchaseCny: unitCost > 0 ? Math.round(unitCost * 100) / 100 : 0,
          qty,
          weightG: w > 0 ? Math.round(w * 100) / 100 : undefined,
          targetRate: (poRateChoice[it.sku] || PM_DEFAULT_RATE) / 100,
          listingPrice: info?.price ?? undefined,
          deliveryMethodName: pkg.deliveryMethod || undefined,
          tplIntegrationType: pkg.tplIntegrationType || undefined,
        },
      });
    });
  }
  if (!entries.length) { pricingPreview.value = {}; return; }
  const seq = ++previewSeq;
  try {
    const data = await previewPricing({ items: entries.map((e) => e.body) });
    if (seq !== previewSeq) return;
    const map = {};
    entries.forEach((e, i) => { map[e.key] = data.items?.[i] ?? null; });
    pricingPreview.value = map;
  } catch (e) {
    if (seq !== previewSeq) return;
    pricingPreview.value = {};
    console.warn('[scan-ship] preview failed', e);
  }
}

function schedulePricingPreview() {
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(loadPricingPreview, 300);
}

function onSkuRateChange(it, event) {
  poRateChoice[it.sku] = Number(event.target.value);
  pricingPreview.value = {}; // 旧建议价在请求期间不可点
  schedulePricingPreview();
}

// 重量输入变化 → 建议价需按新均重重算(防抖)
watch(
  () => JSON.stringify(weightValues),
  () => { if (results.value.length) schedulePricingPreview(); }
);
onUnmounted(() => { if (previewTimer) clearTimeout(previewTimer); });
// 当前包裹的单件均重(实物称重总量 ÷ 包裹内商品总数):
//   - 待发运:优先取重量输入框的录入值(实时预览),未录入回退已保存重量;
//   - 已交运及之后:以保存的打单重量为准(录入值已失效,更正重量后自动联动);
// 无称重返回 null(单价调整回退 SKU 维护重量)
function pkgUnitWeightG(pkg) {
  const totalQty = (pkg.items || []).reduce((s, i) => s + (Number(i.quantity) || 0), 0);
  if (!(totalQty > 0)) return null;
  const raw = String(weightValues[pkg.id] ?? '').trim();
  const typedG = /^\d+$/.test(raw) ? Number(raw) : 0;
  const useTyped = canShipCard(pkg) && typedG > 0; // 仅可操作卡片(待打单/待发运)的输入值有效
  const savedG = pkg.weightG != null ? Number(pkg.weightG) : 0;
  const totalG = useTyped ? typedG : savedG;
  if (!(totalG > 0)) return null;
  return totalG / totalQty;
}
// 调价对比行:全部字段来自服务端预览(unit/listing/suggested),前端只做映射
// unitCost = 行级采购分摊合计(items.purchaseAmount,后端从关联 link 重算维护) / 行数量
// 重量优先用本包裹实物称重(录入/已保存,按件均摊),未称重回退 SKU 维护重量(价格管理)
function skuAdjustRow(pkg, it, idx) {
  const qty = Number(it.quantity) || 0;
  const unitCost = qty > 0 ? (Number(it.purchaseAmount) || 0) / qty : 0;
  const info = skuPricing.value[it.sku] || null;
  const rate = poRateChoice[it.sku] || PM_DEFAULT_RATE;
  const pv = pricingPreview.value[`${pkg.id}:${idx}`] || null;
  const unit = pv?.unit || null;
  const listing = pv?.listing || null;
  const sug = pv?.suggested || null;
  const unitDelivery = unit?.delivery ?? null;
  const canAdjust = !!(it.sku && unitCost > 0 && unit && sug && info?.inCache && info?.hasProductId);
  return {
    rate, unitCost, unitDelivery,
    suggested: sug?.ceil ?? null,
    canAdjust,
    listingPrice: info?.price ?? null,
    // 取整(手动改价模式):只需 SKU 在价格缓存且有 product_id,且当前有现价
    canRoundUp: !!(it.sku && info?.inCache && info?.hasProductId && (info?.price ?? null) != null),
    oldCommission: listing?.commission ?? null,
    newCommission: sug?.commission ?? null,
    oldServiceFee: listing?.serviceFee ?? null,
    newServiceFee: sug?.serviceFee ?? null,
    oldProfit: listing?.profit ?? null,
    newProfit: sug?.profit ?? null,
    oldRateC: listing?.profitRateCost != null ? listing.profitRateCost / 100 : null,
    newRateC: sug?.profitRateCost != null ? sug.profitRateCost / 100 : null,
    missingWhy: !it.sku ? '订单商品缺 SKU'
      : unitCost <= 0 ? '行级采购分摊为 0(未采购或包裹级关联)'
      : !pv ? '利润计算中…'
      : pv.error === 'missing_purchase' ? '行级采购分摊为 0'
      : unit?.weightMissing ? 'SKU 未维护重量(价格管理)'
      : !info?.inCache ? '不在价格缓存(先在价格管理同步价格)'
      : !info?.hasProductId ? '商品缺少 product_id'
      : '',
  };
}
// 一键调价:先同步成本基准(本单分摊单价)再走价格管理改价(服务端按基准复算校验)
async function adjustSkuPrice(pkg, it, idx) {
  const r = skuAdjustRow(pkg, it, idx);
  if (adjustingSku.value || r.suggested == null || !r.canAdjust) return;
  const okc = await confirmStore.ask({
    message: `调整 SKU ${it.sku} 的上架价格?\n现价 ${r.listingPrice != null ? '¥' + r.listingPrice : '无'} → 新价 ¥${r.suggested}(目标成本利润率 ${r.rate}%,划线价将设为 ¥${r.suggested * 2})\n将同步更新该 SKU 成本基准:采购价 ¥${Math.round(r.unitCost * 100) / 100}\n只影响后续新订单,已下单包裹价格不变`,
    confirmText: '调整价格',
  });
  if (!okc) return;
  adjustingSku.value = it.sku;
  try {
    // 1) 成本基准 = 本单分摊单价(price-update 服务端按 SKU 维护采购价复算建议价的前提)
    await setSkuCustoms(it.sku, { purchasePrice: Math.round(r.unitCost * 100) / 100 });
    // 2) 目标率改价(限频/日志/30s 回读均复用价格管理链路)
    await updatePrice({ sku: String(it.sku), newPrice: r.suggested, targetRate: r.rate / 100 });
    show('改价已提交,30秒后自动回读校准', 'success');
    await loadSkuPricing([...new Set(results.value.flatMap((p) => (p.items || []).map((x) => x.sku)).filter(Boolean))]); // 刷新现价显示
  } catch (err) {
    show(err.message || '调价失败', 'error');
  } finally {
    adjustingSku.value = '';
  }
}

// 取整:将当前上架价向上取整到整数元(手动改价模式,不传 targetRate 即走手动链路)
async function roundUpPrice(pkg, it, idx) {
  const r = skuAdjustRow(pkg, it, idx);
  if (adjustingSku.value || !r.canRoundUp || r.listingPrice == null) return;
  const rounded = Math.ceil(r.listingPrice);
  if (rounded === r.listingPrice) {
    show(`当前上架价已是整数 ¥${r.listingPrice.toFixed(2)},无需取整`, 'info');
    return;
  }
  const okc = await confirmStore.ask({
    message: `将 SKU ${it.sku} 的上架价向上取整?\n现价 ¥${r.listingPrice.toFixed(2)} → 新价 ¥${rounded.toFixed(2)}(划线价将设为 ¥${(rounded * 2).toFixed(2)})\n只影响后续新订单,已下单包裹价格不变`,
    confirmText: '取整改价',
  });
  if (!okc) return;
  adjustingSku.value = it.sku;
  try {
    await updatePrice({ sku: String(it.sku), newPrice: rounded });
    show('取整已提交,30秒后自动回读校准', 'success');
    await loadSkuPricing([...new Set(results.value.flatMap((p) => (p.items || []).map((x) => x.sku)).filter(Boolean))]); // 刷新现价显示
  } catch (err) {
    show(err.message || '取整失败', 'error');
  } finally {
    adjustingSku.value = '';
  }
}
async function loadRecords() {
  records.loading = true;
  try {
    const data = await getScanShipRecords({
      day: records.tab,
      page: 1,
      pageSize: records.pageSize,
    });
    records.rows = data?.packages || [];
    records.total = data?.total || 0;
    counts[records.tab] = data?.total || 0;
  } catch (err) {
    show(err.message || String(err), 'error');
    records.rows = [];
    records.total = 0;
  } finally {
    records.loading = false;
  }
}

// 今日/昨日计数独立维护(角标互不影响;轻量请求只取 total)
const counts = reactive({ today: null, yesterday: null });
async function loadCount(day) {
  try {
    const data = await getScanShipRecords({ day, page: 1, pageSize: 1 });
    counts[day] = data?.total || 0;
  } catch { /* 静默 */ }
}
function loadCounts() {
  loadCount('today');
  loadCount('yesterday');
}

function switchRecordTab(key) {
  if (records.tab === key) return;
  records.tab = key;
  loadRecords();
}

// 打单成功后静默刷新(不抢焦点;计数同步更新)
async function refreshRecords() {
  try {
    const data = await getScanShipRecords({
      day: records.tab,
      page: 1,
      pageSize: records.pageSize,
    });
    records.rows = data?.packages || [];
    records.total = data?.total || 0;
    counts[records.tab] = data?.total || 0;
  } catch { /* 静默 */ }
  loadCounts();
}

// 记录行 Ozon 单号 → 跳订单处理页全局搜索(复用妙手订单页"本地包裹"跳转模式)
function jumpToOrderProcess(pkg) {
  router.push({ path: '/order-process', query: { kw: pkg.postingNumber } });
}

// ── 初始化 ───────────────────────────────────────────────
onMounted(() => {
  focusScan();
  loadRecords();
  loadCounts();
  // 本机 + 服务器两组菜鸟组件并行探测(仅状态展示,失败不阻塞——打印时 pickLabelPrinter 会再连)
  getAllPrinters().then(({ local, server }) => {
    agentOnline.value = local.online;
    printers.value = local.printers;
    defaultPrinter.value = local.defaultPrinter || '';
    serverOnline.value = server.online;
    serverPrinters.value = server.printers;
    serverDefaultPrinter.value = server.defaultPrinter || '';
    // 恢复上次指定:记忆值仍在对应组件的打印机列表中才生效(打印机可能已被移除/重命名)
    let saved = '';
    try { saved = localStorage.getItem('erp:labelPrinter') || ''; } catch { /* noop */ }
    if (saved) {
      const { source, name } = parsePrinter(saved);
      const list = source === 'server' ? serverPrinters.value : printers.value;
      // name 为空(local:)表示"本机默认打印机",始终有效;指定名须仍在该组件打印机列表中
      if (!name || list.includes(name)) {
        selectedPrinter.value = encodePrinter(source, name);
      } else {
        selectedPrinter.value = '';
        try { localStorage.removeItem('erp:labelPrinter'); } catch { /* noop */ }
      }
    } else {
      selectedPrinter.value = '';
    }
  });
});

// 打印机下拉提示(根据两组组件在线情况)
const printerSelectTitle = computed(() => {
  if (agentOnline.value !== true && serverOnline.value !== true) return '打印组件未连接,无法选择打印机';
  if (agentOnline.value !== true) return '本机组件未连接,仅服务器组件在线,请选择服务器打印机';
  if (serverOnline.value !== true) return '本机组件在线,打印机默认走本机';
  return '标签打印机(记住上次选择;本机组件优先,服务器组件兜底)';
});

// 指定打印机(编码 local:/server: 存入记忆;''=自动);pickLabelPrinter 优先读该记忆,打印链路无需改动
function onPrinterChange() {
  try {
    if (selectedPrinter.value) localStorage.setItem('erp:labelPrinter', selectedPrinter.value);
    else localStorage.removeItem('erp:labelPrinter');
  } catch { /* noop */ }
}
</script>

<template>
  <div class="scan-ship-page">
    <!-- ① 扫描输入区(sticky,扫码枪主操作目标) -->
    <div class="scan-bar-wrap">
      <div class="scan-bar card">
        <select v-model="scanForm.mode" class="filter-input scan-mode" title="匹配模式:默认模糊(拼单采购单号逗号拼接,精确匹配会漏单)">
          <option value="ss">模糊</option>
          <option value="eq">精确</option>
        </select>
        <input
          ref="scanInputRef"
          v-model.trim="scanForm.keyword"
          class="scan-input"
          type="text"
          aria-label="扫描输入"
          :placeholder="isStockPage ? '扫描/输入 采购快递单号 · 采购单号 · Ozon订单号(自动入库)' : '扫描/输入 采购快递单号 · 采购单号 · Ozon订单号'"
          :readonly="searching"
          @focus="$event.target.select()"
          @keydown.enter="doSearch"
          @keydown="onScanKeydown"
        />
        <button class="btn btn-primary scan-btn" :disabled="searching" @click="doSearch">
          {{ searching ? '搜索中…' : '搜索' }}
        </button>
        <!-- 指定标签打印机(本机组件/服务器组件并行展示,记住上次选择;''=自动) -->
        <select
          v-model="selectedPrinter"
          class="filter-input printer-select"
          :disabled="(agentOnline !== true && serverOnline !== true) || (!printers.length && !serverPrinters.length)"
          :title="printerSelectTitle"
          @change="onPrinterChange"
        >
          <option value="">自动(可用组件默认)</option>
          <optgroup v-if="agentOnline === true" label="本机组件">
            <option value="local:">默认{{ defaultPrinter ? `(${defaultPrinter})` : '' }}</option>
            <option v-for="p in printers" :key="'L' + p" :value="'local:' + p">{{ p }}</option>
          </optgroup>
          <optgroup v-if="serverOnline === true" label="服务器组件">
            <option value="server:">默认{{ serverDefaultPrinter ? `(${serverDefaultPrinter})` : '' }}</option>
            <option v-for="p in serverPrinters" :key="'S' + p" :value="'server:' + p">{{ p }}</option>
          </optgroup>
        </select>
        <span
          class="agent-dot"
          :class="agentOnline === true ? 'on' : agentOnline === false ? 'off' : ''"
          :title="agentOnline === true ? '本机菜鸟组件已连接' : agentOnline === false ? '本机菜鸟组件未连接(打印前请启动组件)' : '正在探测本机组件…'"
        >
          {{ agentOnline === true ? '本机组件已连接' : agentOnline === false ? '本机组件未连接' : '探测本机…' }}
        </span>
        <span
          class="agent-dot"
          :class="serverOnline === true ? 'on' : serverOnline === false ? 'off' : ''"
          :title="serverOnline === true ? '服务器菜鸟组件已连接(SSH 隧道转发)' : serverOnline === false ? '服务器菜鸟组件未连接(检查 SSH 隧道)' : '正在探测服务器组件…'"
        >
          {{ serverOnline === true ? '服务器组件已连接' : serverOnline === false ? '服务器组件未连接' : '探测服务器…' }}
        </span>
      </div>
    </div>

    <!-- ② 结果反馈横幅(自动播报) -->
    <div v-if="banner.text" class="scan-banner" :class="`banner-${banner.type || 'info'}`" role="status" aria-live="polite">
      {{ banner.text }}
    </div>

    <div class="scan-body">
      <!-- ③ 搜索结果(左侧工作区) -->
      <section class="results-col" aria-label="搜索结果">
        <div v-if="!results.length" class="empty card">
          {{ searching ? '搜索中…' : (isStockPage ? '扫描采购快递单号开始入库' : '扫描采购快递单号开始称重打单') }}
        </div>

        <div
          v-for="pkg in results"
          :key="pkg.id"
          class="pkg-card card"
          :class="{
            selected: selectedId === pkg.id,
            disabled: !canShipCard(pkg),
            shipped: canReprintCard(pkg),
          }"
          :aria-current="selectedId === pkg.id ? 'true' : undefined"
          @click="selectCard(pkg)"
        >
          <!-- 订单级信息(横贯整行,2026-09-17 布局):店铺/货件号/状态/下单时间/最迟交运时间/标签/备注 -->
          <div class="pkg-order">
                <div class="order-line order-line1">
                  <span class="order-store">{{ pkg.storeName }}</span>
                  <span class="mono order-posting">{{ pkg.postingNumber }}</span>
                  <button
                    class="copy-btn"
                    title="复制货件号"
                    @click.stop="copyText(pkg.postingNumber, '货件号')"
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M3.5 10.5h-1a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v1" /></svg>
                  </button>
                  <span v-if="pkg.parentId" class="tag tag-mute" title="拆单子件">子件</span>
                  <span class="tag" :class="operateTag(pkg).cls">{{ operateTag(pkg).label }}</span>
                  <!-- 订单标签(只读;与货件号同一行,2026-09-17;同 8 色 hash 口径) -->
                  <span v-for="t in pkg.tags" :key="t" class="ship-tag" :class="tagColorClass(t)">{{ t }}</span>
                </div>
                <!-- 订单备注(只读;本地录入或妙手同步;单行省略,悬浮看全文;货件号行下一行,2026-09-17) -->
                <div v-if="pkg.note" class="order-note" :title="pkg.note">备注:{{ pkg.note }}</div>
                <div class="order-line">
                  下单 {{ fmtTime(pkg.inProcessAt) }}
                  <!-- 2026-11-16:已进入集运中及之后状态,改展示集运时间,不再显示最迟交运倒计时 -->
                  <template v-if="isShippedStage(pkg)">
                    <span v-if="pkg.deliveringDate"> · 集运时间 {{ fmtTime(pkg.deliveringDate) }}</span>
                  </template>
                  <template v-else-if="pkg.lastDeliveryAt">
                    · 最迟交运 {{ fmtTime(pkg.lastDeliveryAt) }}
                    <span class="ship-remain" :class="shipRemainCls(pkg)" :title="'Ozon 最迟交运时间(shipment_date)'">{{ fmtRemain(pkg) }}</span>
                  </template>
                </div>
              </div>

          <div class="pkg-grid">
            <!-- 左列:产品信息 / 右列:采购信息(2026-09-17 布局调整) -->
            <div class="pkg-left">
              <div class="pkg-left-label">产品信息</div>
              <!-- 商品信息(SKU/OfferID 可点击复制,数量独立右列) -->
              <div class="pkg-products">
                <template v-for="(it, i) in pkg.items" :key="i">
                <div class="product-item">
                  <div class="img-hover-wrap">
                    <a v-if="it.picUrl && it.pdpUrl" :href="it.pdpUrl" target="_blank" rel="noopener" class="img-link" title="打开Ozon商品详情页" @click.stop>
                      <img :src="it.picUrl" referrerpolicy="no-referrer" loading="lazy" class="thumb140" alt="" />
                    </a>
                    <img v-else-if="it.picUrl" :src="it.picUrl" referrerpolicy="no-referrer" loading="lazy" class="thumb140" alt="" />
                    <div v-else class="thumb140 thumb-empty">—</div>
                    <img v-if="it.picUrl" :src="it.picUrl" referrerpolicy="no-referrer" class="img-preview" alt="" />
                  </div>
                  <div class="product-main">
                    <div class="product-line alias-line">别名：{{ it.customAlias || '未设置' }}</div>
                    <div class="product-line">
                      <a v-if="it.pdpUrl" :href="it.pdpUrl" target="_blank" rel="noopener" class="mono sku-link" title="打开Ozon商品详情页" @click.stop>SKU:{{ it.sku ?? '—' }}</a>
                      <span v-else class="mono">SKU:{{ it.sku ?? '—' }}</span>
                      <button
                        v-if="it.sku != null"
                        class="copy-btn"
                        title="复制SKU"
                        @click.stop="copyText(it.sku, 'SKU')"
                      >
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M3.5 10.5h-1a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v1" /></svg>
                      </button>
                    </div>
                    <div class="product-line">
                      <span class="mono">Offer ID:{{ it.offerId ?? '—' }}</span>
                      <button
                        v-if="it.offerId != null"
                        class="copy-btn"
                        title="复制Offer ID"
                        @click.stop="copyText(it.offerId, 'Offer ID')"
                      >
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M3.5 10.5h-1a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v1" /></svg>
                      </button>
                    </div>
                    <div class="product-line">单价 {{ fmtMoney(it.price) }}</div>
                  </div>
                  <div class="product-qty" :class="{ 'qty-multi': it.quantity > 1 }">× {{ it.quantity }}</div>
                </div>
                <!-- 单价调整(2026-09-22,默认展开可收起;调整该 SKU 上架价,口径同 OrderProcess 采购弹窗) -->
                <div class="po-card-cmp">
                  <div class="po-cmp-toggle">
                    <div class="po-cmp-toggle-left" @click="togglePoCmp(pkg.id + ':' + it.sku)">
                      <span class="po-cmp-caret">{{ poCmpExpanded[pkg.id + ':' + it.sku] !== false ? '▾' : '▸' }}</span>
                      <span class="po-cmp-title">单价调整</span>
                      <span class="profit-est-sub">调整的是该 SKU 上架价,只影响后续新订单</span>
                    </div>
                    <template v-if="poCmpExpanded[pkg.id + ':' + it.sku] !== false">
                      <select
                        class="filter-input po-rate-select"
                        :value="poRateChoice[it.sku] || PM_DEFAULT_RATE"
                        :disabled="!skuAdjustRow(pkg, it, i).canAdjust"
                        @change="onSkuRateChange(it, $event)"
                      >
                        <option v-for="r in PM_TARGET_RATES" :key="r" :value="r">{{ r }}%</option>
                      </select>
                      <button
                        class="btn btn-ghost btn-sm"
                        :disabled="!skuAdjustRow(pkg, it, i).canAdjust || adjustingSku === it.sku"
                        :title="skuAdjustRow(pkg, it, i).canAdjust ? `按 ${poRateChoice[it.sku] || PM_DEFAULT_RATE}% 成本利润率调整该 SKU 上架价` : skuAdjustRow(pkg, it, i).missingWhy"
                        @click.stop="adjustSkuPrice(pkg, it, i)"
                      >{{ adjustingSku === it.sku ? '调价中…' : '调价' }}</button>
                      <button
                        class="btn btn-ghost btn-sm"
                        :disabled="!skuAdjustRow(pkg, it, i).canRoundUp || adjustingSku === it.sku"
                        :title="skuAdjustRow(pkg, it, i).canRoundUp ? `将当前上架价 ¥${skuAdjustRow(pkg, it, i).listingPrice.toFixed(2)} 向上取整到整数元` : '该 SKU 不在价格缓存或缺少 product_id'"
                        @click.stop="roundUpPrice(pkg, it, i)"
                      >取整</button>
                    </template>
                  </div>
                  <table v-if="poCmpExpanded[pkg.id + ':' + it.sku] !== false" class="po-cmp-table">
                    <tbody>
                      <tr>
                        <td class="cmp-label">销售单价</td>
                        <td class="cmp-old">{{ skuAdjustRow(pkg, it, i).listingPrice != null ? skuAdjustRow(pkg, it, i).listingPrice.toFixed(2) : '—' }}</td>
                        <td class="cmp-arrow">→</td>
                        <td class="cmp-new"><b v-if="skuAdjustRow(pkg, it, i).suggested != null">{{ skuAdjustRow(pkg, it, i).suggested.toFixed(2) }}</b><span v-else class="muted">—</span></td>
                      </tr>
                      <tr>
                        <td class="cmp-label">ozon佣金</td>
                        <td class="cmp-old">{{ skuAdjustRow(pkg, it, i).oldCommission != null ? skuAdjustRow(pkg, it, i).oldCommission.toFixed(2) : '—' }}</td>
                        <td class="cmp-arrow">→</td>
                        <td class="cmp-new">{{ skuAdjustRow(pkg, it, i).newCommission != null ? skuAdjustRow(pkg, it, i).newCommission.toFixed(2) : '—' }}</td>
                      </tr>
                      <tr>
                        <td class="cmp-label">国际物流费<span v-if="skuAdjustRow(pkg, it, i).unitDelivery == null" class="muted">(未维护重量,未扣)</span></td>
                        <td class="cmp-old">{{ skuAdjustRow(pkg, it, i).unitDelivery != null ? skuAdjustRow(pkg, it, i).unitDelivery.toFixed(2) : '—' }}</td>
                        <td class="cmp-arrow"></td>
                        <td class="cmp-new"></td>
                      </tr>
                      <tr>
                        <td class="cmp-label">电子服务费</td>
                        <td class="cmp-old">{{ skuAdjustRow(pkg, it, i).oldServiceFee != null ? skuAdjustRow(pkg, it, i).oldServiceFee.toFixed(2) : '—' }}</td>
                        <td class="cmp-arrow">→</td>
                        <td class="cmp-new">{{ skuAdjustRow(pkg, it, i).newServiceFee != null ? skuAdjustRow(pkg, it, i).newServiceFee.toFixed(2) : '—' }}</td>
                      </tr>
                      <tr>
                        <td class="cmp-label">利润</td>
                        <td class="cmp-old"><b v-if="skuAdjustRow(pkg, it, i).oldProfit != null" :class="{ 'profit-neg': skuAdjustRow(pkg, it, i).oldProfit < 0 }">{{ skuAdjustRow(pkg, it, i).oldProfit.toFixed(2) }}</b><span v-else class="muted">—</span></td>
                        <td class="cmp-arrow">→</td>
                        <td class="cmp-new"><b v-if="skuAdjustRow(pkg, it, i).newProfit != null" :class="{ 'profit-neg': skuAdjustRow(pkg, it, i).newProfit < 0 }">{{ skuAdjustRow(pkg, it, i).newProfit.toFixed(2) }}</b><span v-else class="muted">—</span></td>
                      </tr>
                      <tr>
                        <td class="cmp-label">成本利润率</td>
                        <td class="cmp-old"><span v-if="skuAdjustRow(pkg, it, i).oldRateC != null" :class="{ 'profit-neg': skuAdjustRow(pkg, it, i).oldProfit < 0 }">{{ (skuAdjustRow(pkg, it, i).oldRateC * 100).toFixed(1) }}%</span><span v-else class="muted">—</span></td>
                        <td class="cmp-arrow">→</td>
                        <td class="cmp-new"><span v-if="skuAdjustRow(pkg, it, i).newRateC != null" :class="{ 'profit-neg': skuAdjustRow(pkg, it, i).newProfit < 0 }">{{ (skuAdjustRow(pkg, it, i).newRateC * 100).toFixed(1) }}%</span><span v-else class="muted">—</span></td>
                      </tr>
                    </tbody>
                  </table>
                  <div v-if="poCmpExpanded[pkg.id + ':' + it.sku] !== false && skuAdjustRow(pkg, it, i).missingWhy" class="po-why">{{ skuAdjustRow(pkg, it, i).missingWhy }}</div>
                </div>
                </template>
                <div v-if="!pkg.items?.length" class="muted">—</div>
              </div>
            </div>

            <!-- 右列:采购信息 -->
            <div class="pkg-right">
              <div class="pkg-right-label">采购信息</div>
              <div class="pkg-purchases">
                <div v-if="!pkg.purchaseLinks?.length" class="muted sub">未录入采购信息</div>
                <div v-for="l in pkg.purchaseLinks" :key="l.id" class="purchase-item">
                  <div class="purchase-imgs">
                    <div v-for="(pi, j) in (l.items || []).slice(0, 3)" :key="j" class="img-hover-wrap">
                      <a v-if="goodsDetailUrl(l.platform, pi.goodsId)" :href="goodsDetailUrl(l.platform, pi.goodsId)" target="_blank" rel="noopener" class="img-link" :title="'打开' + platformLabel(l.platform) + '商品详情页'" @click.stop>
                        <img :src="pi.thumbUrl || pi.picUrl" referrerpolicy="no-referrer" loading="lazy" class="thumb140" alt="" />
                      </a>
                      <img v-else :src="pi.thumbUrl || pi.picUrl" referrerpolicy="no-referrer" loading="lazy" class="thumb140" alt="" />
                      <img :src="pi.thumbUrl || pi.picUrl" referrerpolicy="no-referrer" class="img-preview" alt="" />
                    </div>
                    <span v-if="!l.items?.length" class="thumb140 thumb-empty">—</span>
                    <span v-if="l.items?.length > 3" class="muted sub purchase-more">+{{ l.items.length - 3 }}</span>
                  </div>
                  <div class="purchase-info">
                    <div class="purchase-line">
                      <span class="muted">{{ platformLabel(l.platform) }}</span>
                      <a
                        v-if="orderDetailUrl(l.platform, l.purchaseSn)"
                        :href="orderDetailUrl(l.platform, l.purchaseSn)"
                        target="_blank"
                        rel="noopener"
                        class="mono order-link"
                        :title="'打开' + platformLabel(l.platform) + '订单详情'"
                        @click.stop
                      >{{ l.purchaseSn }}</a>
                      <span v-else class="mono">{{ l.purchaseSn || '#' + l.id }}</span>
                      <button
                        v-if="l.purchaseSn"
                        class="copy-btn"
                        title="复制采购订单号"
                        @click.stop="copyText(l.purchaseSn, '采购订单号')"
                      >
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M3.5 10.5h-1a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v1" /></svg>
                      </button>
                    </div>
                    <div class="purchase-line sub muted">采购买家:{{ l.buyerAccount || '—' }}<template v-if="poGoodsCount(l)"> · 数量 ×{{ poGoodsCount(l) }}</template></div>
                    <!-- 采购时间:优先采购单支付时间(pay_at),无则入库时间(gmt_create) -->
                    <div class="purchase-line sub muted" title="优先采购单支付时间,无则本地入库时间">采购时间:{{ fmtTime(l.poPayAt || l.poGmtCreate) }}</div>
                    <!-- 采购金额:分摊到本包裹的金额(口径同 OrderProcess;利润计算即用此口径) -->
                    <div
                      class="purchase-line sub muted"
                      :title="Number(l.paymentAmount) > 0 && Number(l.paymentAmount) !== Number(l.allocatedAmount)
                        ? `本包裹分摊 ¥${Number(l.allocatedAmount ?? 0).toFixed(2)}(采购单整单 ¥${Number(l.paymentAmount).toFixed(2)},拼单按数量分摊)`
                        : '本包裹采购分摊金额'"
                    >采购金额:{{ fmtMoney(l.allocatedAmount) }}</div>
                    <div class="purchase-line sub muted">
                      物流:{{ l.poLogisticsNo ? `${l.poLogisticsCompany || ''} ${l.poLogisticsNo}`.trim() : '—' }}
                      <span v-if="l.poPackages && l.poPackages.length > 1" class="pkg-count"
                        :title="'该采购单拆分为 ' + l.poPackages.length + ' 个快递包裹'">等{{ l.poPackages.length }}个</span>
                      <button
                        v-if="l.poLogisticsNo"
                        class="copy-btn"
                        title="复制快递单号"
                        @click.stop="copyText(l.poLogisticsNo, '快递单号')"
                      >
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M3.5 10.5h-1a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v1" /></svg>
                      </button>
                    </div>
                    <!-- 一单多包裹全量单号(2026-11-08) -->
                    <div v-if="l.poPackages && l.poPackages.length > 1" class="purchase-line sub muted">
                      包裹:
                      <template v-for="(p, pi) in l.poPackages" :key="pi">
                        {{ p.trackingNo }}<span v-if="pi < l.poPackages.length - 1"> · </span>
                      </template>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- 金额与利润计算(商品/采购信息下方整行,公式化展示计算过程) -->
          <div class="profit-block">
            <div class="profit-row profit-head">
              <span class="profit-label">订单金额 <b class="mono">{{ fmtMoney(pkg.orderAmount) }}</b></span>
              <span class="tag" :class="profitEstimated(pkg) ? 'tag-warn' : 'tag-ok'" title="估=预估口径 / 实=真实应计口径">{{ profitEstimated(pkg) ? '估' : '实' }}</span>
              <span class="profit-final">
                利润
                <b
                  class="mono"
                  :class="pkg.profit?.profit > 0 ? 'profit-pos' : pkg.profit?.profit < 0 ? 'profit-neg' : 'muted'"
                >{{ fmtMoney(pkg.profit?.profit) }}</b>
              </span>
            </div>
            <div class="profit-row mono formula">{{ profitCalc(pkg).main }}</div>
            <div v-if="profitCalc(pkg).rates" class="profit-row mono formula sub">{{ profitCalc(pkg).rates }}</div>
            <!-- OGL 运费/拆包完整分析(2026-11-26):整件/拆包全量公式 + 运费/电子服务费/OGL合计 + 结论 -->
            <div
              v-if="pkg.splitAnalysis?.applicable"
              class="split-panel"
              :class="splitAnalysisCls(pkg)"
            >
              <div class="split-panel-head">
                <span class="split-save-name">拆单建议</span>
                <span class="split-panel-badge">{{ splitAnalysisLabel(pkg) }}</span>
                <span class="split-save-val">{{ splitAnalysisText(pkg) }}</span>
                <span v-if="pkg.splitAnalysis.splitEligible" class="split-panel-status">
                  {{ pkg.splitAnalysis.operable ? '可拆包' : '已发货/交运' }}
                </span>
              </div>
              <div class="split-panel-body">
                <div class="split-panel-col">
                  <div class="split-panel-title">
                    整件(不拆) · {{ pkg.splitAnalysis.whole.groupName }}档 ·
                    申报 {{ fmtMoney(pkg.splitAnalysis.whole.valueCny) }} · {{ pkg.splitAnalysis.whole.weightG }}g
                  </div>
                  <div class="mono split-panel-line">{{ pkg.splitAnalysis.whole.formula }}</div>
                  <div v-if="pkg.splitAnalysis.whole.serviceFeeFormula" class="mono split-panel-line sub">
                    {{ pkg.splitAnalysis.whole.serviceFeeFormula }}
                  </div>
                  <div v-if="pkg.splitAnalysis.whole.totalFormula" class="mono split-panel-line split-panel-total">
                    {{ pkg.splitAnalysis.whole.totalFormula }}
                  </div>
                </div>
                <template v-if="pkg.splitAnalysis.splitEligible && pkg.splitAnalysis.best">
                  <div class="split-panel-arrow">→</div>
                  <div class="split-panel-col best">
                    <div class="split-panel-title">最优拆 {{ pkg.splitAnalysis.packagesCount }} 包</div>
                    <div v-for="(sp, si) in pkg.splitAnalysis.best.packages" :key="si" class="split-pkg-line">
                      <div class="split-pkg-head">
                        包{{ si + 1 }} · {{ sp.units }}件({{ sp.weightG }}g, {{ fmtMoney(sp.valueCny) }}) · {{ sp.groupName }}档
                      </div>
                      <div class="mono split-panel-line">{{ sp.formula }}</div>
                      <div v-if="sp.serviceFeeCny != null" class="mono split-panel-line sub">
                        电子服务费 {{ fmtMoney(sp.serviceFeeCny) }} · 合计 {{ fmtMoney(sp.totalCny) }}
                      </div>
                    </div>
                    <div class="mono split-panel-line split-panel-total">
                      运费合计 {{ fmtMoney(pkg.splitAnalysis.best.totalCny) }}
                      <template v-if="pkg.splitAnalysis.serviceFeeCny != null">
                        · 电子服务费 {{ fmtMoney(pkg.splitAnalysis.serviceFeeCny) }} ·
                        OGL合计 {{ fmtMoney(pkg.splitAnalysis.totalCostCny) }}
                      </template>
                    </div>
                    <div class="split-panel-conclusion">{{ splitPanelConclusion(pkg) }}</div>
                  </div>
                </template>
              </div>
              <div v-if="!pkg.splitAnalysis.splitEligible" class="split-panel-reason">
                {{ splitPanelReason(pkg) }}
              </div>
            </div>
          </div>

          <!-- 操作条 -->
          <div class="pkg-actions">
            <!-- 入库(2026-10-13):扫到未入库(awaiting_packaging)订单可直接向 Ozon 确认货件 -->
            <button
              v-if="canShipPkg(pkg)"
              class="btn btn-ghost btn-sm"
              :disabled="shippingPkgId === pkg.id"
              :title="shippingPkgId === pkg.id ? '入库中…' : '向 Ozon 确认全部商品为一个货件(不拆分),入库后方可打印面单'"
              @click.stop="onShipPackage(pkg)"
            >
              <svg class="btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 5L8 1.5 14.5 5V11L8 14.5 1.5 11V5z"/><path d="M1.5 5L8 8l6.5-3M8 8v6.5"/></svg>
              {{ shippingPkgId === pkg.id ? '入库中…' : '入库' }}
            </button>
            <template v-if="canShipCard(pkg)">
              <span class="ref-weight" title="Ozon后台同步重量(按数量加权求和)">Ozon后台 {{ pkg.ozonWeightG != null ? Math.floor(pkg.ozonWeightG) + 'g' : '—' }}</span>
              <span class="ref-weight" title="本系统维护重量">本系统 {{ pkg.systemWeightG != null ? Math.floor(pkg.systemWeightG) + 'g' : '—' }}</span>
              <label class="weight-label" :for="'weight-' + pkg.id">重量(g)</label>
              <input
                :id="'weight-' + pkg.id"
                :ref="(el) => (weightEls[pkg.id] = el)"
                v-model="weightValues[pkg.id]"
                class="weight-input"
                :class="{ 'weight-invalid': weightErrors[pkg.id] }"
                type="text"
                inputmode="numeric"
                autocomplete="off"
                :disabled="selectedId !== pkg.id || printingPkgId === pkg.id"
                :aria-describedby="weightErrors[pkg.id] ? 'weight-err-' + pkg.id : undefined"
                @focus="$event.target.select()"
                @keydown.enter="onSubmitShip(pkg)"
                @input="weightErrors[pkg.id] = ''"
              />
              <button
                class="btn btn-primary ship-btn"
                :disabled="selectedId !== pkg.id || printingPkgId === pkg.id || printingPkgId !== 0"
                :title="retryPkgIds.has(pkg.id) ? '重量已保存,重试打印面单并流转状态' : '录入重量并打印面单,完成打单后进入待发运'"
                @click.stop="retryPkgIds.has(pkg.id) ? onRetryPrint(pkg) : onSubmitShip(pkg)"
              >
                {{ printingPkgId === pkg.id ? '打印中…' : retryPkgIds.has(pkg.id) ? '重试打印' : '称重打单' }}
              </button>
            </template>
            <template v-else-if="canReprintCard(pkg)">
              <span class="tag tag-ok">{{ OPERATE_LABELS[pkg.operateStatus]?.label || pkg.operateStatus }} {{ fmtTime(pkg.dispatchedAt || pkg.waybillPrintedAt || pkg.shippedAt) }}</span>
              <!-- 称重后仍展示 Ozon 重量 / 本系统重量,便于核对 -->
              <span class="ref-weight" title="Ozon后台同步重量(按数量加权求和)">Ozon后台 {{ pkg.ozonWeightG != null ? Math.floor(pkg.ozonWeightG) + 'g' : '—' }}</span>
              <span class="ref-weight" title="本系统维护重量">本系统 {{ pkg.systemWeightG != null ? Math.floor(pkg.systemWeightG) + 'g' : '—' }}</span>
              <!-- 称重重量醒目标识 -->
              <span class="weighed-weight" :title="WEIGHT_SOURCE_LABELS[pkg.weightSource] || ''">
                称重 {{ pkg.weightG != null ? Math.floor(pkg.weightG) + 'g' : '—' }}
                <small v-if="pkg.weightSource">{{ WEIGHT_SOURCE_LABELS[pkg.weightSource] || '' }}</small>
              </span>
              <!-- 更正重量:打单后人工修正(内联输入,Enter 保存 / Esc 取消) -->
              <template v-if="correct.pkgId === pkg.id">
                <input
                  :ref="(el) => (correctEls[pkg.id] = el)"
                  v-model="correct.value"
                  class="weight-input correct-input"
                  :class="{ 'weight-invalid': correct.err }"
                  type="text"
                  inputmode="numeric"
                  autocomplete="off"
                  :aria-label="'更正重量(克)-' + pkg.postingNumber"
                  @focus="$event.target.select()"
                  @keydown.enter="onSubmitCorrect(pkg)"
                  @keydown.escape="onCancelCorrect"
                  @input="correct.err = ''"
                />
                <button
                  class="btn btn-primary btn-sm"
                  :disabled="correct.saving"
                  @click.stop="onSubmitCorrect(pkg)"
                >{{ correct.saving ? '保存中…' : '保存更正' }}</button>
                <button class="btn btn-ghost btn-sm" @click.stop="onCancelCorrect">取消</button>
              </template>
              <template v-else>
                <button
                  class="btn btn-ghost btn-sm"
                  :disabled="printingPkgId !== 0"
                  title="人工修正重量(任意状态可用),利润(估)随之更新"
                  @click.stop="onStartCorrect(pkg)"
                >更正重量</button>
              </template>
              <button
                class="btn btn-ghost btn-sm"
                :disabled="printingPkgId !== 0"
                title="面单丢失或打花时重新打印(缓存秒出,不改状态)"
                @click.stop="onReprint(pkg)"
              >重新打印</button>
            </template>
            <template v-else>
              <span class="tag tag-mute">{{ blockReason(pkg) }} · 不可操作</span>
              <!-- 称重后仍展示 Ozon 重量 / 本系统重量 -->
              <span class="ref-weight" title="Ozon后台同步重量(按数量加权求和)">Ozon后台 {{ pkg.ozonWeightG != null ? Math.floor(pkg.ozonWeightG) + 'g' : '—' }}</span>
              <span class="ref-weight" title="本系统维护重量">本系统 {{ pkg.systemWeightG != null ? Math.floor(pkg.systemWeightG) + 'g' : '—' }}</span>
              <!-- 称重重量醒目标识 + 更正重量(2026-09-22:任意状态均可人工修正重量,利润随之重算) -->
              <span class="weighed-weight" :title="WEIGHT_SOURCE_LABELS[pkg.weightSource] || ''">
                称重 {{ pkg.weightG != null ? Math.floor(pkg.weightG) + 'g' : '—' }}
                <small v-if="pkg.weightSource">{{ WEIGHT_SOURCE_LABELS[pkg.weightSource] || '' }}</small>
              </span>
              <template v-if="correct.pkgId === pkg.id">
                <input
                  :ref="(el) => (correctEls[pkg.id] = el)"
                  v-model="correct.value"
                  class="weight-input correct-input"
                  :class="{ 'weight-invalid': correct.err }"
                  type="text"
                  inputmode="numeric"
                  autocomplete="off"
                  :aria-label="'更正重量(克)-' + pkg.postingNumber"
                  @focus="$event.target.select()"
                  @keydown.enter="onSubmitCorrect(pkg)"
                  @keydown.escape="onCancelCorrect"
                  @input="correct.err = ''"
                />
                <button
                  class="btn btn-primary btn-sm"
                  :disabled="correct.saving"
                  @click.stop="onSubmitCorrect(pkg)"
                >{{ correct.saving ? '保存中…' : '保存更正' }}</button>
                <button class="btn btn-ghost btn-sm" @click.stop="onCancelCorrect">取消</button>
              </template>
              <template v-else>
                <button
                  class="btn btn-ghost btn-sm"
                  :disabled="printingPkgId !== 0"
                  title="人工修正重量(任意状态可用),利润(估)随之更新"
                  @click.stop="onStartCorrect(pkg)"
                >更正重量</button>
              </template>
            </template>
          </div>
          <div v-if="weightErrors[pkg.id]" :id="'weight-err-' + pkg.id" class="error-text weight-err">
            {{ weightErrors[pkg.id] }}
          </div>
          <div v-if="correct.pkgId === pkg.id && correct.err" class="error-text weight-err">
            {{ correct.err }}
          </div>
        </div>
      </section>

      <!-- ④ 右侧参考栏:打单记录(扫描打单页) / 本次扫描入库记录(扫描入库独立页) -->
      <aside v-if="!isStockPage" class="records-col card" aria-label="打单记录">
        <div class="records-head">
          <div class="record-tabs">
            <button
              v-for="t in RECORD_TABS"
              :key="t.key"
              class="tab-btn"
              :class="{ active: records.tab === t.key }"
              @click="switchRecordTab(t.key)"
            >
              {{ t.label }}
              <span v-if="counts[t.key] != null" class="tab-count">{{ counts[t.key] }}</span>
            </button>
          </div>
          <button class="btn btn-ghost btn-sm" :disabled="records.loading" @click="loadRecords" title="刷新打单记录">
            {{ records.loading ? '加载中…' : '刷新' }}
          </button>
        </div>

        <!-- 记录列表(可滚动区域) -->
        <div class="records-list">
          <div v-if="!records.rows.length" class="empty records-empty">
            {{ records.loading ? '加载中…' : (records.tab === 'today' ? '今日暂无打单记录' : '昨日暂无打单记录') }}
          </div>

          <!-- 记录行:第一列图片(70x70 悬浮放大) + 第二列三行(货件号+复制/称重重量/打单时间) -->
          <div
            v-for="p in records.rows"
            :key="p.id"
            class="record-row"
          >
            <div class="img-hover-wrap">
              <img
                v-if="p.items?.[0]?.picUrl"
                :src="p.items[0].picUrl"
                referrerpolicy="no-referrer"
                loading="lazy"
                class="record-thumb"
                alt=""
              />
              <div v-else class="record-thumb thumb-empty">—</div>
              <img
                v-if="p.items?.[0]?.picUrl"
                :src="p.items[0].picUrl"
                referrerpolicy="no-referrer"
                class="img-preview"
                alt=""
              />
            </div>
            <div class="record-main">
              <div class="record-line1">
                <span class="record-store">{{ p.storeName }}</span>
                <span
                  class="link mono record-posting"
                  title="点击跳转订单处理页全局搜索"
                  @click="jumpToOrderProcess(p)"
                >{{ p.postingNumber }}</span>
                <button
                  class="copy-btn"
                  title="复制货件号"
                  @click.stop="copyText(p.postingNumber, '货件号')"
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M3.5 10.5h-1a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v1" /></svg>
                </button>
              </div>
              <div class="record-line" :title="WEIGHT_SOURCE_LABELS[p.weightSource] || ''">
                称重 {{ p.weightG != null ? Math.floor(p.weightG) + 'g' : '—' }}
              </div>
              <div class="record-line">打单时间 {{ fmtTime(p.waybillPrintedAt || p.dispatchedAt) }}</div>
            </div>
          </div>
        </div>
      </aside>

      <!-- 扫描入库独立页:本次入库记录(会话内) -->
      <aside v-if="isStockPage" class="records-col card" aria-label="本次扫描入库记录">
        <div class="records-head">
          <div class="record-tabs">
            <span class="tab-btn active">本次入库</span>
          </div>
          <button class="btn btn-ghost btn-sm" @click="stockRecords.rows = []" title="清空本次入库记录">
            清空
          </button>
        </div>
        <div class="records-list">
          <div v-if="!stockRecords.rows.length" class="empty records-empty">
            扫到待入库订单后自动入库,记录显示在这里
          </div>
          <div v-for="(r, i) in stockRecords.rows" :key="i" class="record-row stock-record">
            <div class="record-line1">
              <span class="record-store">{{ r.time }}</span>
              <span class="link mono record-posting" :class="r.ok ? '' : 'stock-fail'">{{ r.postingNumber || '—' }}</span>
            </div>
            <div class="record-line" :class="r.ok ? 'stock-ok' : 'stock-fail'">{{ r.result }}</div>
          </div>
        </div>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.scan-ship-page {
  padding: 20px 24px 24px;
  max-width: 1440px;
  margin: 0 auto;
}

/* ── ① 扫描输入区(sticky 置顶)── */
.scan-bar-wrap {
  position: sticky;
  top: 0;
  z-index: 10;
}
.scan-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
}
.scan-mode {
  min-width: 76px;
}
.printer-select {
  max-width: 190px;
  min-width: 96px;
  font-size: 12px;
  padding: 5px 6px;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.scan-input {
  flex: 1;
  height: 46px;
  padding: 0 16px;
  border: 2px solid var(--border);
  border-radius: 8px;
  font-size: 17px;
  font-family: ui-monospace, 'Cascadia Code', Menlo, monospace;
  background: #fff;
  color: var(--text);
  transition: border-color 0.15s;
}
.scan-input:hover {
  border-color: #c7cdd6;
}
.scan-input:focus,
.scan-input:focus-visible {
  outline: none;
  border-color: var(--primary);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.15);
}
.scan-input[readonly] {
  background: #f9fafb;
}
.scan-btn {
  height: 46px;
  padding: 0 24px;
  font-size: 15px;
}
.agent-dot {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
}
.agent-dot::before {
  content: '';
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #d1d5db;
}
.agent-dot.on {
  color: var(--success);
}
.agent-dot.on::before {
  background: var(--success);
}
.agent-dot.off {
  color: var(--warning);
}
.agent-dot.off::before {
  background: var(--warning);
}

/* ── ② 结果横幅 ── */
.scan-banner {
  margin-top: 12px;
  padding: 10px 16px;
  border-radius: var(--radius);
  font-size: 14px;
  font-weight: 500;
}
.banner-ok {
  background: #d1fae5;
  color: #059669;
}
.banner-err {
  background: #fee2e2;
  color: var(--danger);
}
.banner-info {
  background: #dbeafe;
  color: #1d4ed8;
}

/* ── 主体分栏 ── */
.scan-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 340px;
  gap: 16px;
  margin-top: 12px;
  align-items: start;
}
@media (max-width: 1100px) {
  .scan-body {
    grid-template-columns: 1fr;
  }
}

/* ── ③ 结果卡片 ── */
.results-col {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.pkg-card {
  position: relative;
  padding: 14px 16px 14px 20px;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.pkg-card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  border-radius: var(--radius) 0 0 var(--radius);
  background: transparent;
}
.pkg-card:hover {
  border-color: #c7cdd6;
}
.pkg-card.selected {
  background: #eff6ff;
  border-color: var(--primary);
}
.pkg-card.selected::before {
  background: var(--primary);
}
.pkg-card.disabled {
  cursor: default;
  opacity: 0.65;
}
.pkg-card.shipped {
  cursor: default;
}

/* 订单信息(三行,黑色字体) */
.pkg-order {
  color: var(--text);
  display: flex;
  flex-direction: column;
  gap: 3px;
  /* 2026-09-17 布局:订单级信息横贯卡片顶部,与下方 产品/采购 两列虚线分隔 */
  padding-bottom: 8px;
  border-bottom: 1px dashed var(--border);
  margin-bottom: 10px;
}
.order-line {
  font-size: 13px;
  color: var(--text);
}
/* 最迟交运剩余时间(2026-09-17):已超时=红加粗 / <24h=红 / <48h=橙 */
.ship-remain {
  font-weight: 600;
}
.ship-remain.remain-warn {
  color: #d97706;
}
.ship-remain.remain-urg {
  color: #dc2626;
}
.ship-remain.remain-over {
  color: #dc2626;
  font-weight: 700;
}
/* ── 订单标签 chip(只读;与货件号同行,2026-09-17;与订单处理页同 8 色 hash 口径)── */
.ship-tag {
  margin: 1px 4px 1px 0;
  padding: 1px 7px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 600;
  max-width: 220px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  background: var(--tag-bg, #e0e7ff);
  color: var(--tag-fg, #4338ca);
}
.ship-tag.tag-c0 { --tag-bg: #e0e7ff; --tag-fg: #4338ca; }
.ship-tag.tag-c1 { --tag-bg: #d1fae5; --tag-fg: #065f46; }
.ship-tag.tag-c2 { --tag-bg: #fef3c7; --tag-fg: #92400e; }
.ship-tag.tag-c3 { --tag-bg: #ffe4e6; --tag-fg: #9f1239; }
.ship-tag.tag-c4 { --tag-bg: #e0f2fe; --tag-fg: #075985; }
.ship-tag.tag-c5 { --tag-bg: #ede9fe; --tag-fg: #5b21b6; }
.ship-tag.tag-c6 { --tag-bg: #fce7f3; --tag-fg: #9d174d; }
.ship-tag.tag-c7 { --tag-bg: #ccfbf1; --tag-fg: #115e59; }
/* 订单备注(只读;本地录入或妙手同步;单行省略,悬浮看全文) */
.order-note {
  margin-top: 4px;
  font-size: 12px;
  font-weight: 600;
  color: #92400e;
  background: #fde68a;
  border-radius: 5px;
  padding: 2px 8px;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.order-line1 {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.order-store {
  font-size: 14px;
  font-weight: 600;
}
.order-posting {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.3px;
}
/* 金额与利润计算块(商品/采购信息下方整行):首行订单金额+利润,次行公式,末行利润率 */
.profit-block {
  margin-top: 12px;
  padding: 10px 12px;
  border: 1px dashed var(--border);
  border-radius: 8px;
  background: #fafbfc;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.profit-row {
  min-width: 0;
}
/* OGL 运费/拆包提示行(2026-11,对齐订单处理页):绿=拆包省,橙=拆包贵,灰=不可拆只展示整件 */
.split-save-row {
  align-items: center;
  margin-top: 2px;
}
.split-save-name {
  font-weight: 600;
}
.split-save-val {
  font-weight: 700;
}
.split-save-save .split-save-name,
.split-save-save .split-save-val {
  color: #16a34a;
}
.split-save-worse .split-save-name,
.split-save-worse .split-save-val {
  color: #d97706;
}
.split-save-worse .split-save-val {
  font-weight: 600;
}
.split-save-info .split-save-name,
.split-save-info .split-save-val {
  color: #6b7280;
}
.split-save-info .split-save-val {
  font-weight: 600;
}
/* 完整拆单建议面板(2026-11-26):整件 vs 最优拆包,含运费/电子服务费/OGL合计 */
.split-panel {
  margin-top: 2px;
  padding: 8px 10px;
  border: 1px solid #e5e6eb;
  border-radius: 8px;
  background: #fff;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.split-panel-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}
.split-panel-badge {
  font-size: 11px;
  padding: 1px 8px;
  border-radius: 999px;
  background: #eef4ff;
  color: #165dff;
}
.split-save-save .split-panel-badge { background: #e8ffea; color: #16a34a; }
.split-save-worse .split-panel-badge { background: #fff7e6; color: #d97706; }
.split-save-info .split-panel-badge { background: #f2f3f5; color: #6b7280; }
.split-panel-status {
  margin-left: auto;
  font-size: 11px;
  color: #86909c;
}
.split-panel-body {
  display: flex;
  gap: 10px;
  align-items: stretch;
  flex-wrap: wrap;
}
.split-panel-col {
  flex: 1 1 320px;
  min-width: 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: #f7f8fa;
}
.split-panel-col.best { background: #f0fdf4; }
.split-panel-title {
  font-size: 12px;
  font-weight: 600;
  color: #1f2329;
  margin-bottom: 2px;
}
.split-panel-line {
  font-size: 11px;
  color: #4e5969;
  word-break: break-all;
  line-height: 1.5;
}
.split-panel-line.sub { color: #86909c; }
.split-panel-total { color: #1f2329; font-weight: 600; margin-top: 2px; }
.split-pkg-line + .split-pkg-line { margin-top: 6px; }
.split-pkg-head { font-size: 11px; color: #4e5969; }
.split-panel-arrow { align-self: center; color: #86909c; }
.split-panel-conclusion {
  margin-top: 4px;
  font-size: 12px;
  font-weight: 600;
  color: #16a34a;
}
.split-save-worse .split-panel-conclusion { color: #d97706; }
.split-save-info .split-panel-conclusion { color: #6b7280; }
.split-panel-reason { font-size: 11px; color: #86909c; }
.profit-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 13px;
  color: var(--text);
}
.profit-label b {
  font-size: 14px;
}
.profit-final {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}
.profit-final b {
  font-size: 16px;
}
.formula {
  font-size: 12.5px;
  color: var(--text);
  word-break: break-all;
  font-variant-numeric: tabular-nums;
  line-height: 1.6;
}
.profit-pos {
  color: var(--success);
}
.profit-neg {
  color: var(--danger);
}

.pkg-products {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.product-item {
  display: flex;
  gap: 12px;
  align-items: center;
}

/* ── 单价调整(2026-09-22,口径/样式对齐 OrderProcess 采购弹窗 po-cmp)── */
.po-card-cmp {
  margin-top: 10px;
  padding: 8px 10px;
  border: 1px dashed var(--border);
  border-radius: 6px;
  background: #fafbfc;
}
.po-cmp-toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.po-cmp-toggle-left {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  user-select: none;
}
.po-cmp-caret {
  width: 14px;
  flex-shrink: 0;
  color: #94a3b8;
}
.po-cmp-title {
  font-size: 13px;
  font-weight: 600;
}
.profit-est-sub {
  font-size: 12px;
  color: #92400e;
  flex: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.po-rate-select {
  width: 64px;
  min-width: 0;
  padding: 4px 6px;
  font-size: 12px;
}
.po-cmp-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.po-cmp-table td {
  padding: 3px 0;
  vertical-align: middle;
}
.cmp-label {
  width: 34%;
  color: var(--muted);
  white-space: nowrap;
}
.cmp-old,
.cmp-new {
  width: 27%;
  text-align: right;
  white-space: nowrap;
}
.cmp-old {
  color: #475569;
}
.cmp-new b {
  font-weight: 600;
  color: var(--text);
}
.cmp-arrow {
  width: 32px;
  text-align: center;
  color: #94a3b8;
}
.po-why {
  margin-top: 6px;
  padding: 4px 8px;
  border-radius: 4px;
  background: #fffbeb;
  color: #b45309;
  font-size: 12px;
}
.product-main {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.product-line {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
/* 数量独立右列:字体加大,>1 时红色(2026-09-15:>1 字号翻倍至 40px 加粗) */
.product-qty {
  margin-left: auto;
  font-size: 20px;
  font-weight: 700;
  color: var(--text);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.qty-multi {
  color: var(--danger);
  font-size: 40px;
  font-weight: 800;
}
/* 复制按钮 */
.copy-btn {
  border: none;
  background: transparent;
  color: #9ca3af;
  cursor: pointer;
  padding: 2px;
  display: inline-flex;
  align-items: center;
  border-radius: 4px;
  flex-shrink: 0;
}
.copy-btn:hover {
  color: var(--primary);
  background: #eff6ff;
}
.copy-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.35);
}
/* 两列布局:左=订单+商品 / 右=采购 */
.pkg-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  gap: 14px;
}
.pkg-left {
  min-width: 0;
}
.pkg-right {
  min-width: 0;
  border-left: 1px dashed var(--border);
  padding-left: 14px;
}
.pkg-right-label {
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 8px;
}
/* 左列"产品信息"标签(2026-09-17 布局:与右列"采购信息"对称) */
.pkg-left-label {
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 8px;
}
@media (max-width: 900px) {
  .pkg-grid {
    grid-template-columns: 1fr;
  }
  .pkg-right {
    border-left: none;
    padding-left: 0;
    border-top: 1px dashed var(--border);
    padding-top: 10px;
  }
}

/* 140x140 缩略图(商品图/采购图,2026-09 要求) + 悬浮放大预览 */
.thumb140 {
  width: 140px;
  height: 140px;
  object-fit: cover;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: #fff;
  flex-shrink: 0;
  display: block;
}
.thumb-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
  font-size: 12px;
}
.img-hover-wrap {
  position: relative;
  flex-shrink: 0;
}
/* 图片详情页链接(订单商品/采购商品;a 包裹 img,inline-flex 保住 140px 方图布局) */
.img-link {
  text-decoration: none;
  color: inherit;
  display: inline-flex;
  min-width: 0;
}
/* 采购订单详情页链接(单号;蓝色示意可点,口径同 OrderProcess) */
.order-link {
  text-decoration: none;
  color: #3b82f6;
}
.order-link:hover {
  text-decoration: underline;
}
/* SKU 链接(Ozon 商品详情页;2026-09-17) */
.sku-link {
  text-decoration: none;
  color: #3b82f6;
}
.sku-link:hover {
  text-decoration: underline;
}
.img-preview {
  display: none;
  position: absolute;
  left: calc(100% + 8px);
  top: 50%;
  transform: translateY(-50%);
  width: 280px;
  height: 280px;
  object-fit: contain;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.2);
  z-index: 30;
  pointer-events: none;
}
.img-hover-wrap:hover .img-preview {
  display: block;
}

.pkg-purchases {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.purchase-item {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}
.purchase-imgs {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  flex-shrink: 0;
  max-width: 300px; /* 2 列 140 图(140×2+6) */
}
.purchase-more {
  align-self: center;
}
.purchase-info {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.purchase-line {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  flex-wrap: wrap;
}
/* 一单多包裹数徽标(2026-11-08) */
.pkg-count {
  flex: none;
  padding: 0 5px;
  border-radius: 999px;
  background: #eef2ff;
  color: #4338ca;
  font-size: 10px;
  line-height: 16px;
  cursor: default;
}

/* 操作条 */
.pkg-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px dashed var(--border);
}
/* 参考重量(Ozon后台/本系统,未设置显示—) */
.ref-weight {
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  cursor: help;
}
/* 称重后重量:醒目徽标(蓝底加粗大字,来源小字) */
.weighed-weight {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  font-size: 16px;
  font-weight: 700;
  color: var(--primary);
  background: #eef4ff;
  border: 1px solid #b8d3ff;
  border-radius: 8px;
  padding: 4px 10px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  cursor: help;
}
.weighed-weight small {
  font-size: 11px;
  font-weight: 400;
  color: var(--muted);
}
.weight-label {
  font-size: 13px;
  color: var(--text);
  font-weight: 500;
  white-space: nowrap;
}
.weight-input {
  width: 150px;
  height: 40px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 16px;
  font-family: ui-monospace, 'Cascadia Code', Menlo, monospace;
  font-variant-numeric: tabular-nums;
  text-align: right;
  background: #fff;
  color: var(--text);
  transition: border-color 0.15s;
}
.weight-input:focus,
.weight-input:focus-visible {
  outline: none;
  border-color: var(--primary);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.15);
}
.weight-input:disabled {
  background: #f3f4f6;
  cursor: not-allowed;
  opacity: 0.7;
}
.weight-input.weight-invalid {
  border-color: var(--danger);
}
/* 更正重量输入框(已交运及之后卡片内联,略窄) */
.correct-input {
  width: 120px;
  height: 34px;
  font-size: 15px;
}
.weight-err {
  margin: 6px 0 0;
  font-size: 12px;
}
.ship-btn {
  height: 40px;
  padding: 0 20px;
  font-size: 14px;
}

/* ── ④ 打单记录 ── */
.records-col {
  padding: 14px 16px;
  position: sticky;
  top: 86px;
}
.records-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.record-tabs {
  display: flex;
  gap: 4px;
}
.tab-btn {
  padding: 6px 12px;
  border: none;
  background: transparent;
  color: var(--muted);
  font-size: 13px;
  cursor: pointer;
  border-bottom: 2px solid transparent;
  touch-action: manipulation;
}
.tab-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.35);
  border-radius: 6px 6px 0 0;
}
.tab-btn:hover {
  color: var(--text);
}
.tab-btn.active {
  color: var(--primary);
  border-bottom-color: var(--primary);
  font-weight: 500;
}
.tab-count {
  display: inline-block;
  min-width: 18px;
  padding: 0 5px;
  margin-left: 4px;
  border-radius: 8px;
  background: #f3f4f6;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.6;
  text-align: center;
}
.tab-btn.active .tab-count {
  background: #dbeafe;
  color: var(--primary);
}
.records-empty {
  padding: 28px 0;
  font-size: 13px;
}
/* 记录列表滚动区(2026-09-16):不分页一次拉全量,限高内部滚动 */
.records-list {
  max-height: 380px;
  min-height: 120px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.record-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 8px 2px;
  border-bottom: 1px solid #f3f4f6;
}
.record-row:last-of-type {
  border-bottom: none;
}
.record-thumb {
  width: 70px;
  height: 70px;
  object-fit: cover;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: #fff;
  flex-shrink: 0;
}
.record-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-top: 2px;
}
.record-line1 {
  display: flex;
  align-items: center;
  gap: 6px;
}
.record-store {
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
}
.record-posting {
  font-size: 13px;
}
.record-line {
  font-size: 12px;
  color: var(--muted);
}
/* 扫描入库独立页:本次入库记录行 */
.stock-record .record-line {
  margin-top: 2px;
}
.stock-ok {
  color: #00b42a;
}
.stock-fail {
  color: #d93026;
}

.mono {
  font-family: ui-monospace, 'Cascadia Code', Menlo, monospace;
}
.sub {
  font-size: 12px;
}
</style>
