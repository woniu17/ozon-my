<script setup>
// 价格管理(2026-09,商品维度定价基准)
// 设计文档: docs/价格管理-概要设计.md
// 数据流:手动同步 Ozon 价格(本地 product_id 映射 + v5 批量并发)→ 缓存;维护采购价/重量(product_data_cache)
//        → 服务端按共享公式算利润/利润率 → 目标成本利润率反推建议价 → 单品改价(限频/日志/30s回读)
// 口径唯一来源:后端 profit-estimator.js + pricing-preview.js(2026-12-14);
// 页面只渲染列表 SQL 字段与 /price-manage/preview 结果,不再保留本地佣金/配送/服务费公式。
import { ref, reactive, onMounted } from 'vue';
import {
  syncPrices, getPriceStores, getPriceList, getPriceSummary, previewPricing, batchPriceChange,
  setSkuCustoms, getSkuOrders, getSkuPriceWatch, enqueueSkuPriceWatch, getSkuPriceWatchTasks, updatePrice,
} from '../api/price-manage.js';
import { getStores } from '../api/stores.js';
import { useToast } from '../components/useToast.js';
import { useConfirmStore } from '../stores/confirm.js';
import AppPager from '../components/AppPager.vue';
import AppModal from '../components/AppModal.vue';

const { show } = useToast();
const confirmStore = useConfirmStore();

// VAT 口径:成本=采购+VAT(售价×22%),成本利润率分母为含税成本(2026-12-14)
const TARGET_RATES = [10, 15, 20, 25, 30, 35, 40, 45, 50, 60, 70, 80];
const DEFAULT_TARGET_RATE = 40;

const SORTS = [
  { key: 'profitRateCost', label: '含税成本利润率' },
  { key: 'profit', label: '当前利润' },
  { key: 'price', label: '售价' },
  { key: 'sales90', label: '90天销量' },
  { key: 'purchase', label: '采购价' },
  { key: 'weight', label: '重量' },
  { key: 'syncedAt', label: '最近同步' },
  { key: 'lastPurchased', label: '最新采购订单' },
];

// ── 状态 ────────────────────────────────────────────────
// 筛选/排序/店铺选择持久化(localStorage,记住上一次选择)
const VIEW_STATE_KEY = 'pm_view_state';
function loadViewState() {
  try { return JSON.parse(localStorage.getItem(VIEW_STATE_KEY)) || {}; } catch { return {}; }
}
const savedView = loadViewState();

const stores = ref([]);            // [{storeId, count, lastSyncedAt}]
const activeStoreId = ref(savedView.activeStoreId || '');     // '' = 全部店铺
const summary = ref(null);
const rows = ref([]);
const loading = ref(false);
const syncing = ref(false);
const pager = ref({ current: 1, total: 0, pageSize: 20 });
const filters = ref({
  keyword: '', purchaseSet: '', weightSet: '', profitRateMin: '', profitRateMax: '',
  hasSales: '', lastOrderRange: '',
  ...(savedView.filters || {}),
});
const sortKey = ref(SORTS.some((s) => s.key === savedView.sortKey) ? savedView.sortKey : 'profitRateCost');
const sortDir = ref(savedView.sortDir === 'desc' ? 'desc' : 'asc'); // 默认升序:最亏的排最前

function persistViewState() {
  try {
    localStorage.setItem(VIEW_STATE_KEY, JSON.stringify({
      activeStoreId: activeStoreId.value,
      filters: filters.value,
      sortKey: sortKey.value,
      sortDir: sortDir.value,
    }));
  } catch { /* 隐私模式等场景忽略 */ }
}
const expanded = ref(new Set());   // 展开的 sku
const ordersMap = ref({});         // sku → 历史订单列表
const ordersLoading = ref({});
const priceWatchMap = ref({});     // sku → { latest, history } 跟卖列表快照
const pwLoading = ref({});         // 展开时加载快照中
const pwTaskStates = ref({});      // sku → 采集任务状态 { status, error_reason }
const pwPollTimer = ref(null);     // 采集任务轮询定时器
const rateChoice = ref({});        // sku → 目标成本利润率(50~200,未选默认100,与H5对齐)
const previewMap = ref({});        // sku → 服务端预览结果(unit/listing/suggested)
const previewError = ref('');
let previewSeq = 0;                // 丢弃过期响应的请求序号
const updatingSku = ref('');
const storeNameMap = ref({});                                     // 店铺 id → 名称
const storeName = (storeId) => storeNameMap.value[storeId] || storeId || '—';

// ── 加载 ────────────────────────────────────────────────
// 店铺 tab = 配置店铺(常驻,首次同步前也能选店触发同步) + 缓存统计(count/最近同步)
async function loadStores(keepActive = false) {
  try {
    const [cacheStores, cfgStores] = await Promise.all([getPriceStores(), getStores()]);
    const byId = new Map((cacheStores || []).map((s) => [s.storeId, s]));
    stores.value = (cfgStores || []).map(
      (s) => byId.get(s.id) || { storeId: s.id, count: 0, lastSyncedAt: null }
    );
    // 店铺 id → 名称映射(如 YQL01),用于 tabs 与商品行展示
    storeNameMap.value = Object.fromEntries(
      (cfgStores || []).map((s) => [s.id, s.name || s.id])
    );
    if (!keepActive) activeStoreId.value = '';
    // 记住的店铺已不存在(被删除)时回退全部
    else if (activeStoreId.value && !stores.value.some((s) => s.storeId === activeStoreId.value)) {
      activeStoreId.value = '';
    }
  } catch (e) {
    show(e.message || '店铺分布加载失败', 'error');
  }
}

async function loadList() {
  loading.value = true;
  try {
    const data = await getPriceList({
      storeId: activeStoreId.value || undefined,
      keyword: filters.value.keyword || undefined,
      purchaseSet: filters.value.purchaseSet || undefined,
      weightSet: filters.value.weightSet || undefined,
      profitRateMin: filters.value.profitRateMin || undefined,
      profitRateMax: filters.value.profitRateMax || undefined,
      hasSales: filters.value.hasSales || undefined,
      lastOrderRange: filters.value.lastOrderRange || undefined,
      sort: sortKey.value,
      dir: sortDir.value,
      page: pager.value.current,
      pageSize: pager.value.pageSize,
      vat: 1,
    });
    rows.value = data.items || [];
    pager.value.total = data.total || 0;
    loadPreview();
  } catch (e) {
    show(e.message || '列表加载失败', 'error');
  } finally {
    loading.value = false;
  }
}

// 批量预览建议价/调整后利润(价格管理默认 OGL;服务端统一公式)
async function loadPreview() {
  const targets = rows.value.filter((r) => Number(r.custom_purchase_price) > 0 && Number(r.weight_g) > 0);
  if (!targets.length) {
    previewMap.value = {};
    previewError.value = '';
    return;
  }
  const seq = ++previewSeq;
  try {
    const data = await previewPricing({
      items: targets.map((r) => ({
        sku: r.sku,
        targetRate: selRate(r) / 100,
        listingPrice: r.price,
      })),
      tplIntegrationType: 'ozon_outsourced',
      includeVat: true,
    });
    if (seq !== previewSeq) return; // 过期响应
    const map = {};
    for (const it of data.items || []) {
      if (it.sku && !it.error) map[it.sku] = it;
    }
    previewMap.value = map;
    previewError.value = '';
  } catch (e) {
    if (seq !== previewSeq) return;
    previewMap.value = {};
    previewError.value = e.message || '利润计算暂不可用';
  }
}

async function loadSummary() {
  try {
    summary.value = await getPriceSummary({ vat: 1 });
  } catch { /* 统计条失败不阻塞 */ }
}

async function refreshAll() {
  await Promise.all([loadList(), loadSummary()]);
}

// 手动刷新:重拉店铺缓存统计 + 当前筛选列表 + 统计条(不触发 Ozon 同步)
async function refreshPage() {
  await Promise.all([loadStores(true), loadList(), loadSummary()]);
}

// ── 同步价格(手动,当前店铺或全部店铺顺序同步) ──
async function syncNow() {
  const targets = activeStoreId.value
    ? [activeStoreId.value]
    : stores.value.map((s) => s.storeId).filter(Boolean);
  if (!targets.length) { show('无可用店铺', 'error'); return; }
  if (!(await confirmStore.ask({
    message: `同步 ${targets.length} 个店铺的 Ozon 价格(按本地商品分批并发拉取${targets.length > 1 ? ',店铺间顺序执行,约需数分钟' : ''})?`,
  }))) return;
  syncing.value = true;
  try {
    let total = 0;
    for (const storeId of targets) {
      const r = await syncPrices(storeId);
      total += r.count || 0;
      if (r.note) { show(`店铺 ${storeId}:${r.note}`, 'error'); continue; }
      const failTip = r.failedBatches ? `,${r.failedBatches} 个批次失败` : '';
      show(`店铺 ${storeId}:同步 ${r.count}/${r.localTotal} 个商品价格${failTip}`, r.failedBatches ? 'error' : 'success');
    }
    await loadStores(true);
    await refreshAll();
    if (total > 0) show(`同步完成,共 ${total} 个商品`, 'success');
  } catch (e) {
    show(e.message || '同步失败', 'error');
  } finally {
    syncing.value = false;
  }
}

// ── 行内编辑采购价/重量(失焦保存) ──
const editBuf = {}; // sku → { purchase, weight } 输入缓冲

function editVal(row, field) {
  if (!editBuf[row.sku]) editBuf[row.sku] = {};
  if (editBuf[row.sku][field] === undefined) {
    const v = field === 'purchase' ? row.custom_purchase_price : row.custom_weight;
    editBuf[row.sku][field] = v == null ? '' : String(v);
  }
  return editBuf[row.sku][field];
}

async function saveCell(row, field) {
  const buf = editBuf[row.sku] || {};
  const raw = (buf[field] ?? '').trim();
  const orig = field === 'purchase' ? row.custom_purchase_price : row.custom_weight;
  const origStr = orig == null ? '' : String(orig);
  if (raw === origStr) return; // 未变化
  const body = field === 'purchase' ? { purchasePrice: raw === '' ? null : Number(raw) } : { weightG: raw === '' ? null : Number(raw) };
  if (raw !== '' && !Number.isFinite(body.purchasePrice ?? body.weightG)) {
    show('请输入数字', 'error');
    return;
  }
  try {
    await setSkuCustoms(row.sku, body);
    show('已保存', 'success');
    // 保存成功立即把新值写回本地行对象再清缓冲:
    // 否则 refreshAll 期间 loading 触发的旧 rows 重渲染会把 editVal 缓冲重新初始化为旧值,
    // 新 rows 到达后缓冲已存在,输入框和利润列就停留在旧值(需刷新页面才恢复)
    if (field === 'purchase') row.custom_purchase_price = body.purchasePrice;
    else row.custom_weight = body.weightG;
    delete editBuf[row.sku];
    await refreshAll();
  } catch (e) {
    show(e.message || '保存失败', 'error');
  }
}

// ── 展开历史订单 + 跟卖列表 ──
async function toggleExpand(row) {
  const s = expanded.value;
  if (s.has(row.sku)) {
    s.delete(row.sku);
  } else {
    s.add(row.sku);
    if (!ordersMap.value[row.sku]) {
      ordersLoading.value[row.sku] = true;
      try {
        ordersMap.value[row.sku] = await getSkuOrders(row.sku, 20);
      } catch (e) {
        show(e.message || '历史订单加载失败', 'error');
        ordersMap.value[row.sku] = [];
      } finally {
        ordersLoading.value[row.sku] = false;
      }
    }
    if (!priceWatchMap.value[row.sku]) {
      loadPriceWatch(row);
    }
  }
  expanded.value = new Set(s); // 触发响应
}

// 加载该 SKU 的跟卖快照(最新 + 近30天历史)
async function loadPriceWatch(row, days = 30) {
  pwLoading.value[row.sku] = true;
  try {
    priceWatchMap.value[row.sku] = await getSkuPriceWatch(row.sku, days);
  } catch (e) {
    show(e.message || '跟卖列表加载失败', 'error');
  } finally {
    pwLoading.value[row.sku] = false;
  }
}

// ── 跟卖采集:入队异步处理 ─────────────────────────────
// 点击"刷新"→ 加入后台采集队列,立即返回;worker 串行采集(profile 被占用自动重试),
// 前端轮询任务状态,完成后自动刷新列表摘要与展开详情。
async function onFetchPriceWatch(row) {
  const st = pwTaskStates.value[row.sku]?.status;
  if (st === 'pending' || st === 'running') return; // 已在队列/采集中
  try {
    const res = await enqueueSkuPriceWatch(row.sku);
    pwTaskStates.value[row.sku] = { sku: row.sku, status: res?.status || 'pending' };
    show('已加入采集队列', 'success');
    startPwPolling();
  } catch (e) {
    show(e.message || '加入采集队列失败', 'error');
  }
}

// 按钮文案:排队中/采集中/重试/刷新
function pwBtnText(row) {
  const st = pwTaskStates.value[row.sku]?.status;
  if (st === 'pending') return '排队中…';
  if (st === 'running') return '采集中…';
  if (st === 'failed') return '重试';
  return '刷新';
}
function pwBtnDisabled(row) {
  const st = pwTaskStates.value[row.sku]?.status;
  return st === 'pending' || st === 'running';
}
function pwBtnTitle(row) {
  const t = pwTaskStates.value[row.sku];
  if (t?.status === 'failed') return `上次采集失败:${t.error_reason || ''}`;
  if (t?.status === 'ok') return '采集完成,点击可重新采集';
  return '刷新跟卖列表';
}

// 轮询任务状态:更新按钮态;任务完成/失败时刷新列表并提示
function startPwPolling() {
  if (pwPollTimer.value) return;
  pwPollTimer.value = setInterval(pollPwTasks, 3000);
  pollPwTasks();
}
async function pollPwTasks() {
  try {
    const tasks = await getSkuPriceWatchTasks();
    const map = {};
    for (const t of tasks) map[t.sku] = t;
    const prev = pwTaskStates.value;
    pwTaskStates.value = map;

    // 检测是否有任务刚结束(pending/running → ok/failed)
    const finished = Object.keys(map).filter(
      (sku) => prev[sku] && ['pending', 'running'].includes(prev[sku]?.status)
        && ['ok', 'failed'].includes(map[sku]?.status)
    );
    if (finished.length) {
      const doneSku = finished[0];
      const st = map[doneSku];
      if (st.status === 'ok') show(`跟卖采集完成:${doneSku}`, 'success');
      else show(`跟卖采集失败:${doneSku} ${st.error_reason || ''}`, 'error');
      await loadList(); // 刷新列表行"跟卖"列摘要
      if (expanded.value.has(doneSku)) {
        await loadPriceWatch({ sku: doneSku }); // 展开行详情同步更新
      }
    }

    const active = tasks.filter((t) => t.status === 'pending' || t.status === 'running').length;
    if (active === 0) stopPwPolling();
  } catch (e) { /* 轮询失败静默,下轮重试 */ }
}
function stopPwPolling() {
  if (pwPollTimer.value) {
    clearInterval(pwPollTimer.value);
    pwPollTimer.value = null;
  }
}

// 以此单回填采购价
async function adoptOrderPrice(row, o) {
  if (o.unit_ref_purchase == null) return;
  if (!(await confirmStore.ask({
    message: `以订单 ${o.posting_number} 的单件采购价 ¥${o.unit_ref_purchase} 回填 SKU ${row.sku} 的采购价?`,
  }))) return;
  try {
    await setSkuCustoms(row.sku, { purchasePrice: Number(o.unit_ref_purchase) });
    show('已回填采购价', 'success');
    await refreshAll();
  } catch (e) {
    show(e.message || '保存失败', 'error');
  }
}

// ── 按成本利润率定价 ──
// 当前行选中的目标率(未选时默认 50%)
function selRate(row) {
  return rateChoice.value[row.sku] || DEFAULT_TARGET_RATE;
}

function suggestedPrice(row) {
  // 建议价只来自服务端(含电子服务费与 OGL 迭代取整)
  return previewMap.value[row.sku]?.suggested?.ceil ?? null;
}

// 当前利润明细:直接映射列表 SQL 字段(与 backend PROFIT 表达式同源)
function currentBreakdown(row) {
  const price = row.price != null ? Number(row.price) : null;
  const purchase = row.custom_purchase_price != null ? Number(row.custom_purchase_price) : null;
  if (!(price > 0) || !(purchase > 0)) return null;
  return {
    price,
    commission: Number(row.commission_cny) || 0,
    delivery: row.delivery_cny != null ? Number(row.delivery_cny) : 0,
    serviceFee: Number(row.service_fee_cny) || 0,
    vat: Number(row.vat_cny) || 0,
    costWithVat: row.cost_with_vat_cny != null ? Number(row.cost_with_vat_cny) : null,
    noVatProfit: Number(row.no_vat_profit_cny) || 0,
    noVatRateCost: row.no_vat_profit_rate_cost,
    vatProfit: Number(row.vat_profit_cny) || 0,
    vatRateCost: row.vat_profit_rate_cost,
  };
}

// 调整利润明细:服务端按建议价(取整后)重算的结果
function adjustedProfit(row) {
  const s = previewMap.value[row.sku]?.suggested;
  if (!s) return null;
  return {
    price: s.ceil,
    commission: s.commission,
    delivery: s.delivery,
    serviceFee: s.serviceFee,
    vat: s.vat,
    costWithVat: s.costWithVat,
    noVatProfit: s.noVatProfit,
    noVatRateCost: s.noVatProfitRateCost,
    vatProfit: s.vatProfit,
    vatRateCost: s.vatProfitRateCost,
  };
}

// 明细 → 展示行(当前/调整两列共用)
function breakdownRows(bd) {
  if (!bd) return null;
  return [
    { k: '销售价格', v: fmtMoney(bd.price) },
    { k: 'ozon佣金', v: fmtMoney(bd.commission) },
    { k: '国际物流费', v: fmtMoney(bd.delivery) },
    { k: '电子服务费', v: fmtMoney(bd.serviceFee) },
    { k: 'VAT(估)', v: fmtMoney(bd.vat) },
    { k: '含税成本', v: fmtMoney(bd.costWithVat) },
    { k: '无VAT利润', v: fmtMoney(bd.noVatProfit), cls: rateClass(bd.noVatProfit) },
    { k: '无VAT成本利润率', v: fmtRate(bd.noVatRateCost), cls: rateClass(bd.noVatRateCost) },
    { k: '有VAT利润', v: fmtMoney(bd.vatProfit), cls: rateClass(bd.vatProfit) },
    { k: '有VAT成本利润率', v: fmtRate(bd.vatRateCost), cls: rateClass(bd.vatRateCost) },
  ];
}

// 利润调整对比行:当前利润 → 按目标率调整后的利润(参考订单处理单价调整表 旧值→新值)
// 每行 { k, v, cls, newV, newCls };无法调整时新值侧为 null
function profitCompareRows(row) {
  const cur = breakdownRows(currentBreakdown(row));
  if (!cur) return null;
  const adj = breakdownRows(adjustedProfit(row));
  if (!adj) return cur.map((l) => ({ ...l, newV: null, newCls: '' }));
  return cur.map((l, i) => ({
    ...l,
    newV: adj[i] ? adj[i].v : null,
    newCls: adj[i] ? adj[i].cls : '',
  }));
}

function canTarget(row) {
  return Number(row.custom_purchase_price) > 0 && Number(row.weight_g) > 0;
}

// 目标率变更:重新批量预览(建议价依赖目标率)
function onRateChange(row, event) {
  rateChoice.value[row.sku] = Number(event.target.value);
  previewMap.value = {}; // 避免旧建议价在请求期间被点击
  loadPreview();
}

async function applyTargetPrice(row) {
  const rate = selRate(row);
  const newPrice = suggestedPrice(row);
  if (newPrice == null) return;
  const old = row.price;
  const delta = old != null ? Math.round(((newPrice - old) / old) * 1000) / 10 : null;
  if (!(await confirmStore.ask({
    message: `确认修改 SKU ${row.sku} 价格?\n${old != null ? `¥${old}` : '无现价'} → ¥${newPrice}${delta != null ? `(${delta > 0 ? '+' : ''}${delta}%)` : ''}\n目标成本利润率 ${rate}%;划线价将设为 ¥${Math.round(newPrice * 2 * 100) / 100}`,
  }))) return;
  updatingSku.value = row.sku;
  try {
    await updatePrice({ sku: row.sku, newPrice, targetRate: rate / 100, vat: true });
    show('改价已提交,30秒后自动回读校准', 'success');
    row.price = newPrice;
    row.old_price = Math.round(newPrice * 2 * 100) / 100;
    await Promise.all([loadList(), loadSummary()]);
  } catch (e) {
    show(e.message || '改价失败', 'error');
  } finally {
    updatingSku.value = '';
  }
}

// ── 批量改价(按当前筛选) ──
const batch = reactive({
  open: false,
  targetRate: DEFAULT_TARGET_RATE,
  loading: false,
  applying: false,
  error: '',
  data: null,
  result: null,
});

function currentFilterPayload() {
  return {
    storeId: activeStoreId.value || undefined,
    keyword: filters.value.keyword || undefined,
    purchaseSet: filters.value.purchaseSet || undefined,
    weightSet: filters.value.weightSet || undefined,
    profitRateMin: filters.value.profitRateMin || undefined,
    profitRateMax: filters.value.profitRateMax || undefined,
    hasSales: filters.value.hasSales || undefined,
    lastOrderRange: filters.value.lastOrderRange || undefined,
  };
}

async function loadBatchPreview() {
  batch.loading = true;
  batch.error = '';
  batch.result = null;
  try {
    batch.data = await batchPriceChange({
      filters: currentFilterPayload(),
      targetRate: batch.targetRate / 100,
      dryRun: true,
    });
  } catch (e) {
    batch.data = null;
    batch.error = e.message || '批量预览失败';
  } finally {
    batch.loading = false;
  }
}

function openBatch() {
  batch.open = true;
  batch.result = null;
  batch.targetRate = DEFAULT_TARGET_RATE;
  loadBatchPreview();
}

function closeBatch() {
  if (batch.applying) return;
  batch.open = false;
}

function onBatchRateChange() {
  batch.result = null;
  loadBatchPreview();
}

function batchUpdateCount() {
  return (batch.data?.items || []).filter((it) => it.action === 'update').length;
}

function batchSkipCount() {
  return (batch.data?.items || []).filter((it) => it.action === 'skip').length;
}
const BATCH_REASON_CN = {
  no_purchase: '无采购价',
  no_weight: '无重量',
  no_product_id: '缺 product_id',
  no_change: '价格无变化',
  no_solution: '无法按目标率定价',
  rate_limited: '1 小时改价 ≥10 次',
  store_not_found: '店铺不存在',
  ozon_call_failed: 'Ozon 调用失败',
};
function batchReasonText(reason) {
  return BATCH_REASON_CN[reason] || reason || '';
}

async function applyBatch() {
  if (batch.applying || !batch.data) return;
  const n = batchUpdateCount();
  if (n <= 0) return;
  if (!(await confirmStore.ask({
    message: `确认按当前筛选批量改价?\n将修改 ${n} 个 SKU,目标含 VAT 成本利润率 ${batch.targetRate}%。\n只影响后续新订单,已下单包裹价格不变。`,
    confirmText: '确认批量改价',
  }))) return;
  batch.applying = true;
  batch.error = '';
  try {
    batch.result = await batchPriceChange({
      filters: currentFilterPayload(),
      targetRate: batch.targetRate / 100,
      dryRun: false,
      confirm: true,
    });
    show(`批量改价完成:成功 ${batch.result.updated},失败 ${batch.result.failed},跳过 ${batch.result.skipped}`, batch.result.failed ? 'error' : 'success');
    await refreshAll();
  } catch (e) {
    batch.error = e.message || '批量改价失败';
  } finally {
    batch.applying = false;
  }
}

// ── 筛选/排序/分页(变更即持久化) ──
function onFilterChange() {
  pager.value.current = 1;
  persistViewState();
  loadList();
}
function toggleSortDir() {
  sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc';
  persistViewState();
  loadList();
}
function onSortChange() {
  // 「最新采购订单」天然看最近:选中时若仍为升序自动转降序(用户手动切回仍生效)
  if (sortKey.value === 'lastPurchased' && sortDir.value === 'asc') sortDir.value = 'desc';
  persistViewState();
  loadList();
}
function onPageChange(p) {
  pager.value.current = p;
  loadList();
}
function switchStore(storeId) {
  activeStoreId.value = storeId;
  pager.value.current = 1;
  expanded.value = new Set();
  persistViewState();
  loadList();
}

// ── 展示 ────────────────────────────────────────────────
const fmtMoney = (v) => (v == null || v === '' ? '—' : `¥${Number(v).toFixed(2)}`);
const fmtNum = (v, digits = 0) => (v == null ? '—' : Number(v).toFixed(digits));
const fmtRate = (v) => (v == null ? '—' : `${Number(v).toFixed(1)}%`);
const fmtTime = (t) => (t ? String(t).slice(0, 16).replace('T', ' ') : '—');
const rateClass = (v) => (v == null ? '' : Number(v) >= 0 ? 'pos' : 'neg');

// ── 跟卖列表展示(价格管理展开行) ──
const PW_STATUS_TEXT = {
  ok: '正常', error: '采集失败', claimed: '采集中', profile_locked: '占用中',
  antibot: '人机验证', pending: '待采集', empty: '无跟卖',
};
const statusText = (s) => PW_STATUS_TEXT[s] || s || '—';

// 我的价 vs 中位数 差值百分比(与后端 gap_pct 同口径:负=我低,正=我高)
function pwVsMedianPct(row) {
  const my = Number(row.pw_my_price ?? row.price);
  const median = Number(row.pw_median_price);
  if (!(my > 0) || !(median > 0)) return null;
  return Math.round(((my - median) / median) * 1000) / 10;
}
// 差值文案:低x%(绿) / 高x%(红) / 持平(灰)
function pwGapText(pct) {
  if (pct == null) return '';
  if (pct > 0) return `高${pct}%`;
  if (pct < 0) return `低${Math.abs(pct)}%`;
  return '持平';
}
function pwGapCls(pct) {
  if (pct == null) return '';
  return pct > 0 ? 'pw-above' : pct < 0 ? 'pw-below' : 'pw-equal';
}

// 价格数字解析(与后端 parsePriceText 同规则:"1 990 ₽" → 1990)
const _plain = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : null);
function parsePrice(raw) {
  if (raw == null) return null;
  const text =
    _plain(raw) ??
    (typeof raw === 'object'
      ? _plain(raw.cardPrice?.price) ??
        _plain(raw.cardPrice?.text) ??
        _plain(raw.cardPrice) ??
        _plain(raw.text) ??
        _plain(raw.price) ??
        _plain(raw.originalPrice) ??
        ''
      : '');
  const m = text.replace(/\s| /g, '').match(/(\d+(?:[.,]\d+)?)/);
  if (!m) return null;
  const n = Number(m[1].replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

// 卖家报价展示文本(price 对象 → 文本)
function sellerPriceText(s) {
  const raw = s?.price;
  if (raw == null) return '—';
  const text =
    _plain(raw) ??
    (typeof raw === 'object'
      ? _plain(raw.cardPrice?.price) ??
        _plain(raw.cardPrice?.text) ??
        _plain(raw.cardPrice) ??
        _plain(raw.text) ??
        _plain(raw.price) ??
        _plain(raw.originalPrice)
      : null);
  return text != null ? text : '—';
}

// 从 Offer ID 提取原SKU:"3977979978-0802-qx" → "3977979978"
function baseSkuFromOfferId(offerId) {
  if (!offerId) return '';
  const m = String(offerId).match(/^(\d+)/);
  return m ? m[1] : '';
}

// 卖家明细列表:插入"我的报价"行后按价格升序(方便查看我在跟卖中的位置)
function pwSortedSellers(row) {
  const latest = priceWatchMap.value[row.sku]?.latest;
  const list = [...(latest?.sellers || [])];
  if (row && row.price != null) {
    list.push({
      name: storeName(row.store_id) + '(我)',
      price: { cardPrice: { price: String(row.price) } },
      sku: String(row.sku),
      id: '',
      link: '',
      productLink: `https://www.ozon.ru/product/${row.sku}`,
      logoImageUrl: '',
      __self: true,
    });
  }
  return list.sort((a, b) => {
    const pa = parsePrice(a.price);
    const pb = parsePrice(b.price);
    if (pa == null && pb == null) return 0;
    if (pa == null) return 1;
    if (pb == null) return -1;
    return pa - pb;
  });
}

// 行高亮:我的报价行(绿) / 被跟卖源商品行(原SKU 与我的 Offer ID 同源,黄)
function pwSellerRowCls(s, row) {
  if (s.__self) return 'self-row';
  const base = baseSkuFromOfferId(row?.offer_id);
  if (base && baseSkuFromOfferId(s.sku) === base) return 'source-row';
  return '';
}

// 我的价格相对中位数的状态(vs_median: above/below/equal,采集时计算)
const pwVsMark = (latest) => {
  if (!latest) return '—';
  if (latest.vs_median === 'above') return '中位 ↑ 高于';
  if (latest.vs_median === 'below') return '中位 ↓ 低于';
  if (latest.vs_median === 'equal') return '中位 ＝ 持平';
  return '—';
};
const pwVsCls = (latest) => {
  if (!latest) return '';
  if (latest.vs_median === 'above') return 'vs-above';
  if (latest.vs_median === 'below') return 'vs-below';
  return 'vs-equal';
};

const OPERATE_TEXT = {
  wait_process: '待采购', wait_stock: '待入库', wait_stick: '待打单',
  wait_dispatch: '待发运', dispatching: '交运中', delivering: '集运中',
  signed: '已签收', settled: '已成功', returned: '已退货', cancelled: '已取消',
};

/** Ozon 商品详情页链接(与订单处理页同款) */
function pdpUrl(row) {
  return row?.sku ? `https://ozon.ru/context/detail/id/${row.sku}` : null;
}

/** 复制文本到剪贴板(降级兼容 http 环境,与订单处理页同款) */
async function copyText(val, label) {
  const s = String(val || '').trim();
  if (!s) return;
  try {
    await navigator.clipboard.writeText(s);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = s;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  show(`${label}已复制:${s}`, 'success');
}

onMounted(async () => {
  await loadStores(true); // keepActive:恢复记住的店铺选择
  await refreshAll();
});
</script>

<template>
  <div class="pm-page">
    <!-- 工具栏:店铺 tabs + 同步按钮 -->
    <div class="pm-toolbar">
      <div class="store-tabs">
        <button class="store-tab" :class="{ active: activeStoreId === '' }" @click="switchStore('')">全部店铺</button>
        <button
          v-for="s in stores" :key="s.storeId"
          class="store-tab" :class="{ active: activeStoreId === s.storeId }"
          :title="s.storeId"
          @click="switchStore(s.storeId)"
        >{{ storeName(s.storeId) }} ({{ s.count }})</button>
      </div>
      <button class="btn" :disabled="loading || syncing" @click="refreshPage" title="重载列表与统计(不触发 Ozon 同步)">
        <svg class="btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.61-3.88M13.5 2.5v3h-3"/></svg>
        刷新
      </button>
      <button class="btn" :disabled="loading" @click="openBatch" title="按当前筛选条件批量预览并改价(含 VAT 成本口径)">
        <svg class="btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h7"/></svg>
        批量改价
      </button>
      <button class="btn btn-primary" :disabled="syncing" @click="syncNow">
        <svg class="btn-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.61-3.88M13.5 2.5v3h-3"/></svg>
        {{ syncing ? '同步中…' : '同步 Ozon 价格' }}
      </button>
    </div>

    <!-- 统计条 -->
    <div class="pm-summary" v-if="summary">
      <span class="sum-item" title="仅统计商品列表中存在的在售商品(不含 Ozon 已归档/下架商品)">商品 <b>{{ summary.total }}</b></span>
      <span class="sum-item">已设采购价 <b>{{ summary.purchaseSet }}</b></span>
      <span class="sum-item">已设重量 <b>{{ summary.weightSet }}</b></span>
      <span class="sum-item sum-warn">有VAT成本率&lt;20% <b>{{ summary.lowProfit }}</b></span>
    </div>

    <!-- 筛选/排序栏 -->
    <div class="pm-filters">
      <input v-model="filters.keyword" class="input" placeholder="SKU / 名称 / offer_id" @change="onFilterChange" />
      <select v-model="filters.purchaseSet" class="input" @change="onFilterChange">
        <option value="">采购价:全部</option>
        <option value="set">已设</option>
        <option value="unset">未设</option>
      </select>
      <select v-model="filters.weightSet" class="input" @change="onFilterChange">
        <option value="">重量:全部</option>
        <option value="set">已设</option>
        <option value="unset">未设</option>
      </select>
      <select v-model="filters.hasSales" class="input" @change="onFilterChange">
        <option value="">销量:全部</option>
        <option value="yes">有销量</option>
        <option value="no">无销量</option>
      </select>
      <select v-model="filters.lastOrderRange" class="input" @change="onFilterChange">
        <option value="">上次下单:全部</option>
        <option value="week">最近一周内</option>
        <option value="7to14">7~14天</option>
        <option value="over14">14天以前</option>
      </select>
      <span class="rate-range">
        含税成本率 <input v-model="filters.profitRateMin" class="input input-narrow" placeholder="min" @change="onFilterChange" /> ~
        <input v-model="filters.profitRateMax" class="input input-narrow" placeholder="max" @change="onFilterChange" /> %
      </span>
      <select v-model="sortKey" class="input" @change="onSortChange">
        <option v-for="s in SORTS" :key="s.key" :value="s.key">按{{ s.label }}排序</option>
      </select>
      <button class="btn" @click="toggleSortDir">{{ sortDir === 'asc' ? '↑ 升序' : '↓ 降序' }}</button>
    </div>

    <!-- 商品列表 -->
    <div class="pm-table-wrap">
      <table class="pm-table">
        <thead>
          <tr>
            <th class="col-expand"></th>
            <th class="col-product">商品</th>
            <th class="col-meta">商品信息</th>
            <th class="col-num col-profit-target">利润与定价</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="row in rows" :key="row.sku">
            <tr class="row-main" :class="{ open: expanded.has(row.sku) }">
              <td class="col-expand" @click="toggleExpand(row)">
                <span class="caret">{{ expanded.has(row.sku) ? '▾' : '▸' }}</span>
              </td>
              <td class="col-product">
                <div class="prod">
                  <div v-if="row.image" class="img-hover-wrap">
                    <a :href="pdpUrl(row)" target="_blank" rel="noopener" class="product-img-box" :title="row.name || '查看Ozon商品'">
                      <img :src="row.image" class="product-img" loading="lazy" referrerpolicy="no-referrer" alt="" />
                    </a>
                    <img class="img-preview" :src="row.image" loading="lazy" referrerpolicy="no-referrer" alt="" />
                  </div>
                  <div v-else class="product-img-box prod-img-empty">无图</div>
                  <div class="prod-info">
                    <a v-if="row.name" :href="pdpUrl(row)" target="_blank" rel="noopener" class="prod-name" :title="row.name">{{ row.name }}</a>
                    <div v-else class="prod-name">(未同步名称)</div>
                    <div class="prod-sku">{{ storeName(row.store_id) }}</div>
                    <div class="prod-sku">
                      SKU：{{ row.sku }}
                      <button class="copy-btn" title="复制SKU" @click.stop="copyText(row.sku, 'SKU')">
                        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                      </button>
                      <span v-if="row.price_index_color === 'RED'" class="tag tag-warn" title="Ozon 价格指数偏红:价格高于市场">市场红</span>
                      <span v-if="row.sales_percent_fbs != null" class="tag" :title="`v5 实际 FBS 佣金率 ${row.sales_percent_fbs}%`">佣金{{ row.sales_percent_fbs }}%</span>
                    </div>
                    <div v-if="row.offer_id" class="prod-sku">
                      Offer ID：{{ row.offer_id }}
                      <button class="copy-btn" title="复制Offer ID" @click.stop="copyText(row.offer_id, 'Offer ID')">
                        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                      </button>
                    </div>
                  </div>
                </div>
              </td>
              <td class="col-num col-meta">
                <div class="meta-row">
                  <span class="meta-label">售价</span>
                  <span class="meta-value">{{ fmtMoney(row.price) }}<span v-if="row.old_price" class="meta-sub">划线¥{{ row.old_price }}</span></span>
                </div>
                <div class="meta-row">
                  <span class="meta-label">销量</span>
                  <span class="meta-value">
                    {{ row.sales90 ?? 0 }}
                    <span v-if="row.last_order_at" class="meta-sub" :title="`总销量 ${row.total_sales ?? 0}`">上次{{ fmtTime(row.last_order_at).slice(0, 10) }}</span>
                    <span v-else-if="row.total_sales == null || row.total_sales === 0" class="meta-sub">无销量</span>
                  </span>
                </div>
                <div class="meta-row">
                  <span class="meta-label">采购价</span>
                  <span class="meta-value">
                    <span class="price-cell meta-edit">
                      <span class="yen">¥</span>
                      <input
                        class="cell-input" :value="editVal(row, 'purchase')"
                        @input="editBuf[row.sku].purchase = $event.target.value"
                        @blur="saveCell(row, 'purchase')" @keyup.enter="$event.target.blur()"
                        placeholder="—" />
                    </span>
                  </span>
                </div>
                <div class="meta-row">
                  <span class="meta-label">重量</span>
                  <span class="meta-value">
                    <input
                      class="cell-input meta-edit-weight" :value="editVal(row, 'weight')"
                      @input="editBuf[row.sku].weight = $event.target.value"
                      @blur="saveCell(row, 'weight')" @keyup.enter="$event.target.blur()"
                      :placeholder="row.weight_g != null ? String(row.weight_g) + '(oz)' : '—'" />
                    <span class="meta-sub">g</span>
                  </span>
                </div>
                <!-- 跟卖摘要:第一行=排名+更新时间+刷新按钮, 第二/三行=最低/中位对比(格式对齐) -->
                <div class="meta-row">
                  <span class="meta-label">跟卖</span>
                  <span class="meta-value">
                    <template v-if="row.pw_seller_count != null && row.pw_seller_count > 0">
                      <span class="pw-rank" :class="{ 'pw-best': row.pw_is_cheapest }">#{{ row.pw_my_rank }}/{{ row.pw_seller_count + 1 }}</span>
                      <span v-if="row.pw_is_cheapest" class="pw-badge">最低价</span>
                      <span class="meta-sub">{{ fmtTime(row.pw_fetched_at) }}</span>
                    </template>
                    <span v-else class="meta-sub">{{ row.pw_seller_count === 0 ? '无跟卖' : row.pw_status ? statusText(row.pw_status) : '未采集' }}</span>
                    <button class="pw-refresh" :disabled="pwBtnDisabled(row)" @click.stop="onFetchPriceWatch(row)" :title="pwBtnTitle(row)">
                      <svg v-if="!['pending', 'running'].includes(pwTaskStates[row.sku]?.status)" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
                      {{ pwBtnText(row) }}
                    </button>
                  </span>
                </div>
                <template v-if="row.pw_seller_count != null && row.pw_seller_count > 0">
                  <div class="meta-row">
                    <span class="meta-label"></span>
                    <span class="meta-value meta-pw-cmp">
                      <span class="pw-k">最低</span>
                      <span class="pw-price">{{ fmtMoney(row.pw_min_price) }}</span>
                      <span class="pw-diff" :class="pwGapCls(row.pw_gap_pct)">{{ pwGapText(row.pw_gap_pct) }}</span>
                    </span>
                  </div>
                  <div class="meta-row">
                    <span class="meta-label"></span>
                    <span class="meta-value meta-pw-cmp">
                      <span class="pw-k">中位</span>
                      <span class="pw-price">{{ fmtMoney(row.pw_median_price) }}</span>
                      <span class="pw-diff" :class="pwGapCls(pwVsMedianPct(row))">{{ pwGapText(pwVsMedianPct(row)) }}</span>
                    </span>
                  </div>
                </template>
              </td>
              <!-- 利润与定价:上=利润对比(分析),下=目标率/划线价/改价(执行) -->
              <td class="col-num col-profit-target" :title="canTarget(row) ? `按 ${selRate(row)}% 成本利润率定价后的对比` : '需先维护采购价与重量'">
                <div class="pt-wrap">
                  <div class="pt-profit">
                    <template v-if="profitCompareRows(row)">
                      <div v-for="l in profitCompareRows(row)" :key="l.k" class="cmp-row">
                        <span class="cmp-label">{{ l.k }}</span>
                        <span class="cmp-old" :class="l.cls">{{ l.v }}</span>
                        <span class="cmp-arrow">→</span>
                        <span class="cmp-new" :class="l.newCls">{{ l.newV != null ? l.newV : '—' }}</span>
                      </div>
                    </template>
                    <span v-else class="sub">—</span>
                    <span v-if="previewError" class="sub" :title="previewError">利润计算暂不可用</span>
                  </div>
                  <div class="pt-act">
                    <span class="tg-line pt-mark">
                      <span class="tg-label">划线价</span>
                      <b>{{ suggestedPrice(row) != null ? '¥' + suggestedPrice(row) * 2 : '—' }}</b>
                    </span>
                    <select
                      class="rate-select"
                      :value="rateChoice[row.sku] ?? DEFAULT_TARGET_RATE"
                      :disabled="!canTarget(row)"
                      :title="canTarget(row) ? '选择目标成本利润率,再点改价' : '需先维护采购价与重量'"
                      @change="onRateChange(row, $event)"
                    >
                      <option v-for="r in TARGET_RATES" :key="r" :value="r">{{ r }}%</option>
                    </select>
                    <button
                      v-if="canTarget(row)" class="btn btn-sm btn-primary"
                      :disabled="updatingSku === row.sku || suggestedPrice(row) == null" @click="applyTargetPrice(row)"
                    >{{ updatingSku === row.sku ? '提交中' : '改价' }}</button>
                  </div>
                </div>
              </td>
            </tr>
            <!-- 展开行:跟卖列表 + 历史订单 -->
            <tr v-if="expanded.has(row.sku)" class="row-orders">
              <td :colspan="4">
                <!-- 跟卖列表 -->
                <div class="pw-section">
                  <div class="pw-head">
                    <span class="orders-title">跟卖列表</span>
                    <button class="btn btn-mini" :disabled="pwBtnDisabled(row)" @click="onFetchPriceWatch(row)" :title="pwBtnTitle(row)">
                      {{ ['pending', 'running'].includes(pwTaskStates[row.sku]?.status) ? pwBtnText(row) : '采集跟卖' }}
                    </button>
                  </div>

                  <div v-if="pwLoading[row.sku]" class="orders-loading">加载跟卖列表…</div>
                  <template v-else-if="priceWatchMap[row.sku]?.latest">
                    <template v-if="priceWatchMap[row.sku].latest.seller_count > 0">
                      <div class="pw-overview">
                        <span class="pw-ov-item">我的价 <b>{{ fmtMoney(row.price) }}</b></span>
                        <span class="pw-ov-item">最低 <b>{{ fmtMoney(priceWatchMap[row.sku].latest.min_price) }}</b></span>
                        <span class="pw-ov-item">中位 <b>{{ fmtMoney(priceWatchMap[row.sku].latest.median_price) }}</b></span>
                        <span class="pw-ov-item">排名 <b>#{{ priceWatchMap[row.sku].latest.my_rank }}/{{ priceWatchMap[row.sku].latest.seller_count }}</b></span>
                        <span class="pw-ov-item gap" :class="(priceWatchMap[row.sku].latest.gap_pct ?? 0) > 0 ? 'gap-above' : 'gap-below'">
                          差最低 {{ priceWatchMap[row.sku].latest.gap_pct != null ? priceWatchMap[row.sku].latest.gap_pct + '%' : '—' }}
                        </span>
                        <span class="pw-ov-item vs" :class="pwVsCls(priceWatchMap[row.sku].latest)">{{ pwVsMark(priceWatchMap[row.sku].latest) }}</span>
                        <span class="pw-ov-item pw-time" :title="priceWatchMap[row.sku].latest.fetched_at || ''">快照 {{ fmtTime(priceWatchMap[row.sku].latest.fetched_at) }}</span>
                      </div>
                      <table class="orders-table pw-sellers">
                        <thead>
                          <tr><th class="pw-rank-th">#</th><th>卖家</th><th>报价</th><th>链接</th></tr>
                        </thead>
                        <tbody>
                          <tr v-for="(s, i) in pwSortedSellers(row)" :key="(s.id || s.sku || i) + '-' + i" :class="pwSellerRowCls(s, row)">
                            <td class="pw-rank">{{ i + 1 }}</td>
                            <td>
                              <img v-if="s.logoImageUrl" :src="s.logoImageUrl" class="pw-logo" loading="lazy" referrerpolicy="no-referrer" alt="" />
                              <span class="pw-name">{{ s.name || s.sellerName || s.id || '—' }}</span>
                            </td>
                            <td class="price-min">{{ sellerPriceText(s) }}</td>
                            <td>
                              <a v-if="s.productLink" :href="s.productLink" target="_blank" rel="noopener">查看</a>
                              <span v-else>—</span>
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </template>
                    <div v-else class="orders-empty">该商品当前无跟卖</div>
                  </template>
                  <div v-else class="orders-empty">
                    <template v-if="pwTaskStates[row.sku]?.status === 'failed'">
                      跟卖采集失败:{{ pwTaskStates[row.sku].error_reason || '未知原因' }},可点击上方按钮重试
                    </template>
                    <template v-else>暂无跟卖快照,可点击「采集跟卖」即时获取</template>
                  </div>
                </div>

                <!-- 历史订单 -->
                <div v-if="ordersLoading[row.sku]" class="orders-loading">加载历史订单…</div>
                <template v-else-if="(ordersMap[row.sku] || []).length">
                  <div class="orders-title">历史订单(最新 {{ ordersMap[row.sku].length }} 条)</div>
                  <table class="orders-table">
                    <thead>
                      <tr>
                        <th>订单号</th><th>下单时间</th><th>状态</th><th>数量</th>
                        <th>单价</th><th>包裹采购合计</th><th>包裹称重重量</th><th>单件采购价格</th><th>单件称重重量</th><th></th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="o in ordersMap[row.sku]" :key="o.posting_number">
                        <td class="mono">{{ o.posting_number }}</td>
                        <td>{{ fmtTime(o.in_process_at) }}</td>
                        <td>
                          <span class="tag">{{ OPERATE_TEXT[o.operate_status] || o.operate_status }}</span>
                          <span v-if="o.is_ignored" class="tag tag-warn">搁置</span>
                        </td>
                        <td>{{ o.quantity }}</td>
                        <td>{{ fmtMoney(o.unit_price) }}</td>
                        <td>{{ fmtMoney(o.total_purchase_amount) }}</td>
                        <td>{{ o.pkg_weigh_weight != null ? o.pkg_weigh_weight + ' g' : '—' }}</td>
                        <td>{{ fmtMoney(o.unit_ref_purchase) }}</td>
                        <td>{{ o.unit_weigh_weight != null ? o.unit_weigh_weight + ' g' : '—' }}</td>
                        <td>
                          <button v-if="o.unit_ref_purchase != null" class="btn-link" @click="adoptOrderPrice(row, o)">以此单回填</button>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </template>
                <div v-else class="orders-empty">该 SKU 暂无本地订单记录</div>
              </td>
            </tr>
          </template>
          <tr v-if="!loading && rows.length === 0">
            <td :colspan="6" class="empty-tip">
              暂无数据{{ stores.length === 0 ? ',请先点击右上角「同步 Ozon 价格」' : '' }}
            </td>
          </tr>
        </tbody>
      </table>
      <div v-if="loading" class="loading-mask"><SkeletonTable :rows="6" :cols="6" /></div>
    </div>

    <!-- 批量改价(按当前筛选) -->
    <AppModal :open="batch.open" title="批量改价（含 VAT 成本）" size="xl" @update:open="batch.open = $event">
      <div class="batch-modal">
        <div class="batch-top">
          <span class="batch-hint">按当前筛选条件匹配全部 SKU；先预览，确认后才会提交 Ozon。单批上限 200 个。</span>
          <label class="batch-rate">
            目标含 VAT 成本利润率
            <select v-model.number="batch.targetRate" class="input" @change="onBatchRateChange">
              <option v-for="r in TARGET_RATES" :key="r" :value="r">{{ r }}%</option>
            </select>
          </label>
        </div>
        <div v-if="batch.loading" class="batch-loading">正在计算批量建议价…</div>
        <div v-else-if="batch.error" class="batch-error">{{ batch.error }}</div>
        <template v-else-if="batch.data">
          <div class="batch-stats">
            <span>匹配 <b>{{ batch.data.matched }}</b> 个 SKU</span>
            <span>可改价 <b>{{ batchUpdateCount() }}</b></span>
            <span>跳过 <b>{{ batchSkipCount() }}</b></span>
            <span v-if="batch.data.matched > batch.data.limit" class="batch-error">超过单批上限，请缩小筛选范围</span>
          </div>
          <div class="batch-table-wrap">
            <table class="batch-table">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>现价</th>
                  <th>建议价</th>
                  <th>涨幅</th>
                  <th>当前无VAT利润</th>
                  <th>调整后无VAT利润</th>
                  <th>当前无VAT成本率</th>
                  <th>调整后无VAT成本率</th>
                  <th>当前有VAT利润</th>
                  <th>调整后有VAT利润</th>
                  <th>当前有VAT成本率</th>
                  <th>调整后有VAT成本率</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="it in batch.data.items" :key="it.sku">
                  <td class="mono">{{ it.sku }}</td>
                  <td>{{ fmtMoney(it.price) }}</td>
                  <td>{{ it.suggestedPrice != null ? fmtMoney(it.suggestedPrice) : '—' }}</td>
                  <td :class="it.increasePct > 0 ? 'profit-neg' : 'profit-pos'">{{ it.increasePct != null ? (it.increasePct > 0 ? '+' : '') + it.increasePct.toFixed(2) + '%' : '—' }}</td>
                  <td>{{ fmtMoney(it.currentNoVatProfit) }}</td>
                  <td>{{ fmtMoney(it.newNoVatProfit) }}</td>
                  <td>{{ fmtRate(it.currentNoVatRateCost) }}</td>
                  <td>{{ fmtRate(it.newNoVatRateCost) }}</td>
                  <td>{{ fmtMoney(it.currentVatProfit) }}</td>
                  <td>{{ fmtMoney(it.newVatProfit) }}</td>
                  <td>{{ fmtRate(it.currentVatRateCost) }}</td>
                  <td>{{ fmtRate(it.newVatRateCost) }}</td>
                  <td>
                    <span v-if="it.action === 'update'" class="batch-ok">可改价</span>
                    <span v-else class="batch-skip" :title="batchReasonText(it.skipReason)">跳过：{{ batchReasonText(it.skipReason) }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-if="batch.data.matched <= batch.data.limit" class="batch-actions">
            <button class="btn btn-primary" :disabled="batch.applying || batchUpdateCount() === 0" @click="applyBatch">
              {{ batch.applying ? '执行中…' : `确认改价（${batchUpdateCount()} 个）` }}
            </button>
            <span class="batch-hint">执行后将按建议价更新 Ozon，并写入价格变更日志。</span>
          </div>
        </template>
        <div v-else class="batch-loading">暂无匹配数据</div>

        <div v-if="batch.result" class="batch-result">
          <b>执行结果</b>：成功 {{ batch.result.updated }}，失败 {{ batch.result.failed }}，跳过 {{ batch.result.skipped }}
          <div v-if="batch.result.items?.some((x) => x.status !== 'updated')" class="batch-fails">
            <div v-for="it in batch.result.items.filter((x) => x.status !== 'updated')" :key="it.sku">
              {{ it.sku }} · {{ it.status === 'failed' ? '失败' : '跳过' }} · {{ it.reason || '' }}
            </div>
          </div>
        </div>
      </div>
    </AppModal>

    <!-- 分页 -->
    <div class="pm-footer">
      <span class="footer-info">共 {{ pager.total }} 个商品</span>
      <AppPager :modelValue="pager.current" :total="pager.total" :pageSize="pager.pageSize" @update:modelValue="onPageChange" />
    </div>
  </div>
</template>

<style scoped>
.pm-page {
  padding: 16px;
  /* 与订单处理页同款:去掉 1560px 上限,宽屏下表格(≥1900px)全列同屏展示,不横向滚动 */
  margin: 0 auto;
  color: var(--text-primary, #374151);
}

/* 工具栏 */
.pm-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.store-tabs { display: flex; gap: 6px; flex-wrap: wrap; }
.store-tab {
  padding: 4px 12px;
  border: 1px solid var(--border, #d1d5db);
  background: var(--bg-card, #fff);
  border-radius: 6px;
  cursor: pointer;
  font-size: 13px;
  color: var(--text-secondary, #6b7280);
}
.store-tab.active {
  background: var(--tag-bg, #e0e7ff);
  color: var(--tag-fg, #4338ca);
  border-color: var(--tag-fg, #4338ca);
}

/* 统计条 */
.pm-summary {
  display: flex;
  gap: 18px;
  align-items: center;
  padding: 8px 14px;
  background: var(--bg-card, #fff);
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 8px;
  margin-bottom: 10px;
  font-size: 13px;
  color: var(--text-secondary, #6b7280);
  flex-wrap: wrap;
}
.sum-item b { color: var(--text-primary, #111827); margin-left: 2px; }
.sum-warn b { color: #b45309; }

/* 筛选栏 */
.pm-filters {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.input {
  padding: 5px 8px;
  border: 1px solid var(--border, #d1d5db);
  border-radius: 6px;
  font-size: 13px;
  background: var(--bg-card, #fff);
  color: var(--text-primary, #374151);
}
.input:focus { outline: none; border-color: var(--tag-fg, #4338ca); }
.input-narrow { width: 56px; text-align: center; }
.rate-range { font-size: 13px; color: var(--text-secondary, #6b7280); display: flex; align-items: center; gap: 4px; }

.btn {
  padding: 5px 12px;
  border: 1px solid var(--border, #d1d5db);
  border-radius: 6px;
  background: var(--bg-card, #fff);
  cursor: pointer;
  font-size: 13px;
  color: var(--text-primary, #374151);
}
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-primary { background: var(--primary); border-color: var(--primary); color: #fff; }
.btn-primary:hover:not(:disabled) { background: var(--primary-hover); }
.btn-sm { padding: 2px 8px; font-size: 12px; }
.btn-mini { padding: 1px 10px; font-size: 12px; border-radius: 4px; }
.btn-link {
  border: none; background: none; color: var(--primary); cursor: pointer;
  font-size: 12px; padding: 0 2px; text-decoration: underline;
}

/* 表格 */
.pm-table-wrap { position: relative; overflow: auto; max-height: 70vh; background: var(--bg-card, #fff); border: 1px solid var(--border, #e5e7eb); border-radius: 8px; }
/* 表格整体:字体放大 1.4 倍(13→18px),内部小号字同步放大 */
.pm-table { width: 100%; border-collapse: collapse; font-size: 18px; min-width: 1240px; }
.pm-table .sub { font-size: 15px; }
.pm-table .mono { font-size: 17px; }
.pm-table .tag { font-size: 15px; }
.pm-table .btn-sm { font-size: 17px; }
.pm-table thead th {
  text-align: left; padding: 8px 10px;
  background: var(--bg, #f9fafb);
  border-bottom: 1px solid var(--border, #e5e7eb);
  font-weight: 600; white-space: nowrap;
  color: var(--text-secondary, #6b7280);
}
.pm-table tbody td { padding: 7px 10px; border-bottom: 1px solid var(--border, #eef0f3); vertical-align: middle; }
.row-main:hover { background: var(--bg, #f9fafb); }
.row-main.open { background: var(--tag-bg, #eef2ff); }

.col-expand { width: 28px; cursor: pointer; text-align: center; color: var(--text-secondary, #9ca3af); }
.col-num { text-align: right; white-space: nowrap; }
/* 商品列定宽:防止 auto 布局把表格富余空间全塞给本列(内容约 380px,实测曾被撑到 722px) */
.col-product { min-width: 340px; width: 380px; }
/* 利润与定价列:固定 470px,容纳无VAT/有VAT四行完整标签 + 操作区 */
.col-profit-target { width: 470px; }
/* 合并列"商品信息":售价/销量/采购价/重量 每项占一行,名称左、值右(参考当前利润列) */
.col-meta { width: 280px; }
/* 采购价输入:¥ 内嵌输入框左侧,与数字同框(视觉上 ¥12.36 一体) */
.price-cell { position: relative; display: inline-block; }
.price-cell .yen { position: absolute; left: 8px; top: 50%; transform: translateY(-50%); color: var(--text-secondary, #6b7280); pointer-events: none; }
.price-cell .cell-input { width: 86px; padding-left: 24px; text-align: right; }

/* 商品信息每行:名称(左) 值(右) 两端对齐 */
.meta-row { display: flex; justify-content: space-between; align-items: center; gap: 10px; line-height: 1.55; white-space: nowrap; }
.meta-label { flex-shrink: 0; color: var(--text-secondary, #6b7280); }
.meta-value { display: inline-flex; align-items: center; justify-content: flex-end; gap: 4px; font-weight: 500; }
.meta-sub { font-size: 13px; color: var(--text-secondary, #9ca3af); }
.meta-edit { display: inline-flex; }
.meta-edit .cell-input { width: 74px; padding-left: 20px; font-size: 16px; }
.meta-edit-weight { width: 64px; text-align: right; font-size: 16px; padding: 3px 6px; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--text-primary, #374151); }
.meta-edit-weight:hover { border-color: var(--border, #d1d5db); background: var(--bg-card, #fff); }
.meta-edit-weight:focus { outline: none; border-color: var(--tag-fg, #4338ca); background: var(--bg-card, #fff); }

.pos { color: #047857; }
.neg { color: #dc2626; }
.sub { font-size: 11px; color: var(--text-secondary, #9ca3af); font-weight: normal; }
.mono { font-family: monospace; font-size: 12px; }
.tag {
  display: inline-block; padding: 0 6px; border-radius: 4px;
  font-size: 11px; background: var(--tag-bg, #e0e7ff); color: var(--tag-fg, #4338ca);
  margin-left: 4px;
}
.tag-warn { background: #fef3c7; color: #b45309; }

/* 商品列 */
.prod { display: flex; gap: 8px; align-items: flex-start; }
/* 商品图(与订单处理页同款:120×120 缩略图 + hover 右侧 280 大图预览) */
.img-hover-wrap { position: relative; flex-shrink: 0; }
.product-img-box {
  flex: 0 0 120px;
  width: 120px;
  height: 120px;
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 6px;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #f9fafb;
}
.product-img { max-width: 100%; max-height: 100%; object-fit: contain; display: block; }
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
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 8px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.2);
  z-index: 30;
  pointer-events: none;
}
.img-hover-wrap:hover .img-preview { display: block; }
.prod-img-empty {
  display: flex; align-items: center; justify-content: center;
  font-size: 15px; color: var(--text-secondary, #9ca3af); background: var(--bg, #f3f4f6);
}
/* 复制小图标(与订单处理页同款) */
.copy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  background: transparent;
  color: #94a3b8;
  cursor: pointer;
  vertical-align: middle;
  border-radius: 3px;
  flex: 0 0 auto;
}
.copy-btn:hover { color: #3b82f6; background: #eff6ff; }
.prod-info { min-width: 0; }
.prod-name {
  font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 260px;
  color: var(--text-primary, #111827);
}
/* 名称为链接时 */
a.prod-name { text-decoration: none; display: block; }
a.prod-name:hover { color: #4338ca; text-decoration: underline; }
/* 店铺名/SKU/OfferID:黑色字体(与名称区分层级) */
.prod-sku { font-size: 15px; color: var(--text-primary, #111827); margin-top: 3px; }

/* 单元格输入 */
.cell-input {
  width: 84px; padding: 3px 6px; text-align: right;
  border: 1px solid transparent; border-radius: 4px; background: transparent;
  font-size: 18px; color: var(--text-primary, #374151);
}
.cell-input:hover { border-color: var(--border, #d1d5db); background: var(--bg-card, #fff); }
.cell-input:focus { outline: none; border-color: var(--tag-fg, #4338ca); background: var(--bg-card, #fff); }

/* 按成本利润率定价:三子列(价格×目标率×改价按钮) */
/* 利润与定价列:上=利润对比(分析),下=划线价+目标率+改价(执行) */
.pt-wrap { display: flex; flex-direction: column; align-items: stretch; gap: 5px; }
.pt-profit { display: flex; flex-direction: column; align-items: flex-end; gap: 1px; }
.pt-act { display: flex; align-items: center; justify-content: flex-end; gap: 10px; padding-top: 6px; border-top: 1px dashed var(--border, #e5e7eb); }
.tg-line { font-size: 15px; white-space: nowrap; }
.tg-label { display: inline-block; color: var(--text-secondary, #6b7280); margin-right: 4px; }
.rate-select {
  padding: 3px 8px; font-size: 13px; line-height: 1.5;
  border: 1px solid var(--border, #e5e7eb); border-radius: 6px;
  background: var(--bg-card, #fff); color: var(--text, #1f2937); cursor: pointer;
}
.rate-select:hover:not(:disabled) { border-color: var(--primary); }
.rate-select:focus-visible { outline: none; box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.25); }
.rate-select:disabled { opacity: .5; cursor: not-allowed; }

/* 利润调整列(当前→调整):参考订单处理单价调整表,旧值→新值对比 */
.cmp-row { display: flex; align-items: center; gap: 8px; line-height: 1.6; white-space: nowrap; font-variant-numeric: tabular-nums; font-size: 16px; }
.cmp-label { width: 150px; flex-shrink: 0; white-space: nowrap; color: var(--text-secondary, #6b7280); }
.cmp-old { width: 74px; flex-shrink: 0; text-align: right; color: #475569; }
.cmp-arrow { width: 20px; flex-shrink: 0; text-align: center; color: #94a3b8; }
.cmp-new { width: 74px; flex-shrink: 0; text-align: right; font-weight: 600; color: var(--text-primary, #1f2937); }
.cmp-old.pos, .cmp-new.pos { color: #047857; }
.cmp-old.neg, .cmp-new.neg { color: #dc2626; }

/* 展开订单行 */
.row-orders > td { background: var(--bg, #f9fafb); padding: 10px 14px; }
.orders-title { font-size: 17px; color: var(--text-secondary, #6b7280); margin-bottom: 6px; }
.orders-table { width: 100%; border-collapse: collapse; font-size: 17px; background: var(--bg-card, #fff); }
.orders-table th {
  text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--border, #e5e7eb);
  color: var(--text-secondary, #6b7280); font-weight: 500; white-space: nowrap;
}
.orders-table td { padding: 4px 8px; border-bottom: 1px solid var(--border, #f3f4f6); }
.orders-loading, .orders-empty { font-size: 17px; color: var(--text-secondary, #9ca3af); padding: 8px 0; }

/* 跟卖列表(价格管理展开行) */
.pw-section { margin-bottom: 12px; }
.pw-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.pw-head .orders-title { margin-bottom: 0; }
.pw-overview {
  display: flex; flex-wrap: wrap; align-items: center; gap: 14px;
  padding: 8px 12px; margin-bottom: 8px;
  background: var(--bg-card, #fff); border: 1px solid var(--border, #e5e7eb); border-radius: 6px;
  font-size: 15px; color: var(--text-secondary, #6b7280);
}
.pw-ov-item b { color: var(--text-primary, #374151); font-weight: 600; }
.pw-ov-item.gap-above { color: #dc2626; }
.pw-ov-item.gap-below { color: #16a34a; }
.pw-ov-item.vs-above { color: #dc2626; }
.pw-ov-item.vs-below { color: #16a34a; }
.pw-ov-item.vs-equal { color: var(--text-secondary, #6b7280); }
.pw-time { color: var(--text-secondary, #9ca3af); }
.pw-sellers .pw-rank { color: var(--text-secondary, #9ca3af); text-align: center; }
.pw-sellers .price-min { font-weight: 600; white-space: nowrap; }
.pw-logo { width: 18px; height: 18px; border-radius: 50%; vertical-align: middle; margin-right: 6px; object-fit: cover; }
.pw-name { font-size: 14px; }
.pw-sellers .self-row { background: #ecfdf5; }
.pw-sellers .source-row { background: #fefce8; }
.pw-sellers .self-row td { border-bottom-color: #d1fae5; }

/* 列表行"跟卖"摘要(已并入商品信息列):第一行=排名+操作, 第二/三行=最低/中位对比 */
.pw-rank { font-size: 16px; font-weight: 700; white-space: nowrap; }
.pw-rank.pw-best { color: #16a34a; }
.pw-badge { flex-shrink: 0; font-size: 11px; font-weight: 600; padding: 0 5px; border-radius: 3px; background: #d1fae5; color: #047857; }
/* 最低/中位对比行:标签/价格/差值 三栏定宽右对齐,两行格式一致 */
.meta-pw-cmp { gap: 8px; }
.pw-k { width: 36px; flex-shrink: 0; color: var(--text-secondary, #6b7280); font-weight: 400; }
.pw-price { width: 76px; flex-shrink: 0; text-align: right; font-weight: 500; }
.pw-diff { width: 72px; flex-shrink: 0; text-align: right; font-size: 13px; font-weight: 600; }
.pw-diff.pw-above { color: #dc2626; }
.pw-diff.pw-below { color: #16a34a; }
.pw-diff.pw-equal { color: var(--text-secondary, #9ca3af); }
.pw-time { font-size: 15px; color: var(--text-secondary, #9ca3af); white-space: nowrap; }
.pw-refresh {
  display: inline-flex; align-items: center; gap: 3px;
  padding: 1px 7px;
  border: 1px solid var(--border, #d1d5db); border-radius: 4px;
  background: var(--bg-card, #fff); color: var(--text-secondary, #6b7280);
  font-size: 12px; cursor: pointer;
}
/* 跟卖第二行小字:排名/差值/采集时间 */
.pw-refresh:hover:not(:disabled) { border-color: var(--tag-fg, #4338ca); color: var(--tag-fg, #4338ca); }
.pw-refresh:disabled { opacity: 0.5; cursor: not-allowed; }

.empty-tip { text-align: center; padding: 40px 0; color: var(--text-secondary, #9ca3af); }
.loading-mask { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(255,255,255,0.6); font-size: 13px; color: var(--text-secondary, #6b7280); }


/* 批量改价弹窗 */
.batch-modal { display: flex; flex-direction: column; gap: 12px; }
.batch-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.batch-hint { font-size: 12px; color: var(--text-secondary, #6b7280); }
.batch-rate { font-size: 13px; display: inline-flex; align-items: center; gap: 6px; }
.batch-loading { padding: 24px 0; text-align: center; color: var(--text-secondary, #6b7280); }
.batch-error { color: #dc2626; font-size: 13px; }
.batch-stats { display: flex; gap: 18px; font-size: 13px; color: var(--text-secondary, #4b5563); }
.batch-table-wrap { max-height: 52vh; overflow: auto; border: 1px solid var(--border, #e5e7eb); border-radius: 6px; }
.batch-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.batch-table th, .batch-table td { padding: 6px 8px; border-bottom: 1px solid var(--border, #f0f1f3); text-align: right; white-space: nowrap; }
.batch-table th:first-child, .batch-table td:first-child { text-align: left; }
.batch-table thead th { position: sticky; top: 0; background: var(--bg-card, #fff); z-index: 1; }
.batch-ok { color: #16a34a; }
.batch-skip { color: #b45309; }
.batch-actions { display: flex; align-items: center; gap: 12px; }
.batch-result { padding: 10px 12px; border-radius: 6px; background: var(--bg-subtle, #f8fafc); font-size: 13px; }
.batch-fails { margin-top: 6px; max-height: 120px; overflow: auto; color: #b45309; font-size: 12px; }

/* 底部 */
.pm-footer {
  display: flex; align-items: center; justify-content: space-between;
  margin-top: 10px; font-size: 13px; color: var(--text-secondary, #6b7280);
}
</style>
