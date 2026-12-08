<template>
  <view v-if="pkg" class="page">
    <!-- 头部:店铺 + 货件号 + 状态徽标 + 信息网格 -->
    <view class="card">
      <view class="head-line">
        <text class="store">{{ pkg.storeName }}</text>
        <view v-if="pkg.isIgnored" class="tag-group">
          <text class="op-tag op-mute">搁置</text>
          <text class="op-tag" :class="'op-' + opTag.cls">{{ opTag.label }}</text>
        </view>
        <text v-else class="op-tag" :class="'op-' + opTag.cls">{{ opTag.label }}</text>
      </view>
      <view class="head-line">
        <template v-if="isQcPosting(pkg.postingNumber)">
          <text class="qc-badge">质检单</text>
          <text class="posting qc">{{ pkg.postingNumber }}</text>
          <text class="copy-btn" @click.stop="copyText(pkg.postingNumber, '货件号')"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></text>
        </template>
        <text v-else class="posting">{{ pkg.postingNumber }}<text class="copy-btn" @click.stop="copyText(pkg.postingNumber, '货件号')"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></text></text>
        <text v-if="pkg.parentId" class="split-badge child">子件(母件 {{ pkg.parentId }})</text>
        <text v-else-if="pkg.hasChildren" class="split-badge mother">母件</text>
        <!-- 剩发倒计时(2026-10-13:上移到头部右侧,超时红色醒目) -->
        <text v-if="showCountdown" class="countdown-badge" :class="{ overdue: cd.overdue }">{{ cd.overdue ? '已超时 ' : '剩发 ' }}{{ cd.text }}</text>
      </view>
      <view v-if="pkg.tags && pkg.tags.length" class="tags-line">
        <text v-for="t in pkg.tags" :key="t" class="tag-chip">{{ t }}</text>
      </view>

      <!-- 利润概览条(2026-10-13:金额/采购/利润一屏可见,替代原 info-list 中的散行) -->
      <view v-if="pkg.profit" class="profit-strip">
        <view class="profit-cell">
          <text class="profit-k">订单金额</text>
          <!-- fmtMoney 自带 ¥ 前缀,不再拼字面 ¥(2026-11-03) -->
          <text class="profit-v">{{ fmtMoney(pkg.orderAmount) }}</text>
        </view>
        <view class="profit-cell">
          <text class="profit-k">采购合计</text>
          <text class="profit-v">{{ fmtMoney(pkg.totalPurchaseAmount) }}</text>
        </view>
        <view class="profit-cell">
          <text class="profit-k">{{ profitLabel(pkg) }}</text>
          <text class="profit-v" :class="profitClass(pkg)">{{ fmtMoney(pkg.profit.profit) }}</text>
        </view>
        <view v-if="pkg.profit.profitRateCost != null" class="profit-cell">
          <text class="profit-k">成本利润率</text>
          <text class="profit-v" :class="pkg.profit.profitRateCost >= 0 ? 'profit-pos' : 'profit-neg'">{{ fmtRate(pkg.profit.profitRateCost) }}</text>
        </view>
      </view>

      <!-- 主信息:单列展示核心字段(金额相关已上移利润概览条,此处留状态/时间/重量/佣金) -->
      <view class="info-list">
        <view class="info-row"><text class="k">Ozon状态</text><text class="v">{{ ozonStatusText }}{{ pkg.substatus ? ' · ' + pkg.substatus : '' }}</text></view>
        <view class="info-row"><text class="k">下单时间</text><text class="v">{{ fmtTime(pkg.inProcessAt) }}<text v-if="weekdayCN(pkg.inProcessAt)" class="weekday">（{{ weekdayCN(pkg.inProcessAt) }}）</text></text></view>
        <view class="info-row"><text class="k">最晚发货</text><text class="v">{{ fmtTime(pkg.shipmentDate) }}<text v-if="weekdayCN(pkg.shipmentDate)" class="weekday">（{{ weekdayCN(pkg.shipmentDate) }}）</text></text></view>
        <!-- 2026-11:订单处理时间展示(与 web 端对齐:入库 stockedAt/打单 waybillPrintedAt/交运 dispatchedAt) -->
        <view v-if="pkg.stockedAt" class="info-row"><text class="k">入库时间</text><text class="v">{{ fmtTime(pkg.stockedAt) }}<text v-if="weekdayCN(pkg.stockedAt)" class="weekday">（{{ weekdayCN(pkg.stockedAt) }}）</text></text></view>
        <view v-if="pkg.waybillPrintedAt && (!pkg.dispatchedAt || pkg.waybillPrintedAt !== pkg.dispatchedAt)" class="info-row"><text class="k">打单时间</text><text class="v">{{ fmtTime(pkg.waybillPrintedAt) }}<text v-if="weekdayCN(pkg.waybillPrintedAt)" class="weekday">（{{ weekdayCN(pkg.waybillPrintedAt) }}）</text></text></view>
        <view v-if="pkg.dispatchedAt" class="info-row"><text class="k">交运时间</text><text class="v">{{ fmtTime(pkg.dispatchedAt) }}<text v-if="weekdayCN(pkg.dispatchedAt)" class="weekday">（{{ weekdayCN(pkg.dispatchedAt) }}）</text></text></view>
        <view class="info-row"><text class="k">重量</text><text class="v">{{ pkg.weightG != null ? Math.floor(pkg.weightG) + 'g' : '—' }}</text></view>
        <view class="info-row"><text class="k">销售佣金</text><text class="v">{{ pkg.accrual?.saleFee != null ? fmtMoney(pkg.accrual.saleFee) : '—' }}</text></view>
        <view class="info-row"><text class="k">国际配送(估)</text><text class="v">{{ pkg.profit?.delivery != null ? fmtMoney(pkg.profit.delivery) : '—' }}</text></view>
        <view v-if="pkg.profit?.serviceFee != null" class="info-row"><text class="k">电子服务费(估)</text><text class="v">{{ fmtMoney(pkg.profit.serviceFee) }}</text></view>
      </view>

      <!-- 其它信息:折叠 -->
      <view class="info-more">
        <view class="info-more-toggle" @click="infoOpen = !infoOpen">
          <text>{{ infoOpen ? '收起其它信息' : '更多订单信息' }}</text>
          <text class="info-more-arrow" :class="{ open: infoOpen }">›</text>
        </view>
        <view v-if="infoOpen" class="info-grid">
          <!-- 金额信息(2026-10-13:佣金/国际配送/成本利润率已上移主列表,折叠区保留其它) -->
          <view class="info-item"><text class="k">其它费用</text><text class="v">{{ pkg.accrual ? fmtMoney(pkg.accrual.others) : '—' }}</text></view>
          <view v-if="pkg.profit?.profitRateSale != null" class="info-item"><text class="k">销售利润率</text><text class="v">{{ fmtRate(pkg.profit.profitRateSale) }}</text></view>
          <!-- 其他信息 -->
          <view class="info-item"><text class="k">买家</text><text class="v">{{ pkg.buyerName || '—' }}</text></view>
          <view class="info-item"><text class="k">配送方式</text><text class="v">{{ pkg.deliveryMethod || '—' }}</text></view>
          <view class="info-item"><text class="k">发货仓库</text><text class="v">{{ pkg.warehouse || '—' }}</text></view>
          <view v-if="pkg.isReturned" class="info-item"><text class="k">退货状态</text><text class="v">{{ returnState }}</text></view>
          <view v-if="isCancelled && cancelReasonText" class="info-item"><text class="k">取消原因</text><text class="v">{{ cancelReasonText }}</text></view>
        </view>
      </view>
    </view>

    <!-- OGL 运费/拆包分析(2026-11):所有 OGL 订单展示整件运费,可拆订单对比拆包省/贵 -->
    <view v-if="pkg.splitAnalysis?.applicable" class="card split-analysis-card" :class="'split-card-' + detailSplitCls(pkg)">
      <view class="section-title">
        OGL 运费分析
        <text class="split-status" :class="detailSplitStatusCls(pkg)">{{ detailSplitStatusLabel(pkg) }}</text>
      </view>
      <view class="split-save-head">
        <text class="split-save-big" :class="'split-big-' + detailSplitCls(pkg)">{{ detailSplitConclusion(pkg) }}</text>
      </view>
      <view class="split-block whole">
        <view class="split-block-title">整件(不拆) · {{ pkg.splitAnalysis.whole.groupName }}档</view>
        <view class="split-formula">{{ pkg.splitAnalysis.whole.formula }}</view>
        <view v-if="pkg.splitAnalysis.whole.serviceFeeFormula" class="split-formula">{{ pkg.splitAnalysis.whole.serviceFeeFormula }}</view>
        <view v-if="pkg.splitAnalysis.whole.totalFormula" class="split-formula split-total-inline">{{ pkg.splitAnalysis.whole.totalFormula }}</view>
      </view>
      <template v-if="pkg.splitAnalysis.splitEligible">
        <view class="split-block best">
          <view class="split-block-title">最优拆 {{ pkg.splitAnalysis.packagesCount }}包</view>
          <view v-for="(p, i) in pkg.splitAnalysis.best.packages" :key="i" class="split-pkg">
            <view class="split-pkg-head">包{{ i + 1 }} · {{ p.units }}件({{ p.weightG }}g, ¥{{ p.valueCny }}) · {{ p.groupName }}档</view>
            <view class="split-formula">{{ p.formula }}</view>
            <view v-if="p.serviceFeeCny != null" class="split-formula">电子服务费 ¥{{ Number(p.serviceFeeCny).toFixed(2) }} · 合计 ¥{{ Number(p.totalCny).toFixed(2) }}</view>
          </view>
          <view class="split-total">合计: {{ pkg.splitAnalysis.formula }}</view>
          <view v-if="pkg.splitAnalysis.serviceFeeFormula" class="split-total">+ {{ pkg.splitAnalysis.serviceFeeFormula }}</view>
          <view v-if="pkg.splitAnalysis.totalFormula" class="split-total">{{ pkg.splitAnalysis.totalFormula }}</view>
        </view>
      </template>
    </view>

    <!-- 产品行 -->
    <view class="card">
      <view class="section-title">商品({{ items.length }})</view>
      <view v-for="(it, i) in items" :key="i" class="prod">
        <image
          v-if="it.picUrl"
          class="prod-img"
          :src="it.picUrl"
          mode="aspectFill"
          lazy-load
          @click="previewImg(it.picUrl)"
        />
        <view v-else class="prod-img"></view>
        <view class="prod-main">
          <view class="prod-title" :class="{ link: it.sku }" @click="openGoodsPage(it.sku)">{{ it.title || '—' }}</view>
          <view class="prod-sub"><text v-if="it.sku">SKU {{ it.sku }}</text></view>
          <view class="prod-sub"><text>OfferID {{ it.offerId || '—' }}</text></view>
          <!-- 单件口径(2026-10-13):售价 + 采购分摊/件 + 毛利/件(未扣配送) -->
          <view class="prod-sub">
            <text>单价 {{ fmtMoney(it.price) }}</text>
            <text v-if="unitCostOf(it) != null" class="prod-alloc"> · 采购 {{ fmtMoney(unitCostOf(it)) }}</text>
            <text v-if="grossOf(it) != null" class="prod-gross" :class="grossOf(it) >= 0 ? 'profit-pos' : 'profit-neg'"> · 毛利/件 {{ fmtMoney(grossOf(it)) }}</text>
          </view>
          <!-- 本系统重量维护(2026-11):直接设置该 SKU 本系统重量,参与包裹重量计算;留空=清除 -->
          <view class="prod-sub prod-weight">
            <text class="pw-label">本系统重量</text>
            <input
              class="weight-input"
              type="number"
              :value="it.customWeightG != null ? String(it.customWeightG) : ''"
              :placeholder="it.ozonWeightG != null ? String(it.ozonWeightG) : '0'"
              @blur="saveSkuWeight(it, $event)"
              @confirm="saveSkuWeight(it, $event)"
            />
            <text class="weight-unit">g</text>
            <text class="weight-ozon">Ozon {{ it.ozonWeightG != null ? it.ozonWeightG + 'g' : '—' }}</text>
          </view>
          <!-- 跟卖快照(2026-11):下单时市场跟卖对比,三行:排名/最低价/中位数(有快照才显示) -->
          <view v-if="pwSnap[it.sku]" class="prod-pw">
            <view class="pw-line">
              <text class="pw-label">跟卖(下单时) 排名</text>
              <text class="pw-rank" :class="{ 'pw-pos': isCheapest(pwSnap[it.sku]) }">{{ rankText(pwSnap[it.sku]) }}</text>
            </view>
            <view class="pw-line">
              <text class="pw-label">最低</text>
              <text class="pw-val">{{ fmtMoney(pwSnap[it.sku].min_price) }}</text>
              <text class="pw-gap" :class="gapCls(pwSnap[it.sku], 'min')">{{ gapText(pwSnap[it.sku], 'min') }}</text>
            </view>
            <view class="pw-line">
              <text class="pw-label">中位</text>
              <text class="pw-val">{{ fmtMoney(pwSnap[it.sku].median_price) }}</text>
              <text class="pw-gap" :class="gapCls(pwSnap[it.sku], 'median')">{{ gapText(pwSnap[it.sku], 'median') }}</text>
            </view>
          </view>
        </view>
        <view class="prod-qty">×{{ it.quantity }}</view>
      </view>
      <view v-if="!items.length" class="muted-line">—</view>
    </view>

    <!-- 采购关联 -->
    <view class="card">
      <view class="section-title">采购关联({{ links.length }})</view>
      <view v-if="!links.length" class="muted-line">未录入采购</view>
      <view v-for="l in links" :key="l.id" class="po">
        <view class="po-head">
          <text class="po-platform">{{ platformLabel(l.platform) }}</text>
          <view class="po-sn-wrap">
            <text
              v-if="orderDetailUrl(l.platform, l.purchaseSn)"
              class="po-sn link"
              @click="openOrderPage(l.platform, l.purchaseSn)"
            >{{ l.purchaseSn }}</text>
            <text v-else class="po-sn">{{ l.purchaseSn || '#' + l.purchaseOrderId }}</text>
            <text v-if="l.purchaseSn" class="copy-tag" @click.stop="copyText(l.purchaseSn, '采购单号')">复制</text>
          </view>
          <text class="po-status">{{ poStatusLabel(l.poStatus) }}</text>
        </view>
        <view class="po-meta">
          <text class="po-amt">分摊 {{ fmtMoney(l.allocatedAmount) }}</text>
          <text v-if="l.sellerName" class="po-meta-item">{{ l.sellerName }}</text>
          <text v-if="l.buyerAccount" class="po-meta-item">买:{{ l.buyerAccount }}</text>
        </view>
        <view v-for="(pi, j) in l.items" :key="j" class="po-goods">
          <image
            v-if="pi.thumbUrl || pi.picUrl"
            class="po-img"
            :src="pi.thumbUrl || pi.picUrl"
            mode="aspectFill"
            lazy-load
            @click="previewImg(pi.thumbUrl || pi.picUrl)"
          />
          <view v-else class="po-img"></view>
          <view class="po-goods-main">
            <view class="po-goods-title">{{ pi.goodsName || pi.title || '采购商品' }}</view>
            <view class="po-goods-sub">{{ pi.spec ? pi.spec + ' · ' : '' }}¥{{ pi.price ?? '—' }} × {{ pi.number || pi.num || 1 }}</view>
          </view>
        </view>
        <view v-if="l.poLogisticsNo" class="po-logi">
          <text class="po-logi-company">{{ l.poLogisticsCompany }}</text>
          <text class="po-logi-no link" @click="copyText(l.poLogisticsNo, '快递单号')">{{ l.poLogisticsNo }}</text>
        </view>
      </view>
    </view>

    <!-- 历史货源(2026-12):该 SKU 维护过的货源商品,含最近采购价/次数与货源链接 -->
    <view v-if="suppliers.length" class="card source-card">
      <view class="section-title">历史货源 · 采购参考({{ suppliers.length }})</view>
      <view v-for="s in suppliers" :key="s.id" class="po">
        <view class="po-head">
          <text class="po-platform">{{ platformLabel(s.platform) }}</text>
          <text v-if="s.isPrimary" class="primary-tag">主货源</text>
          <text v-if="s.purchaseCount > 0" class="src-count">已采购 {{ s.purchaseCount }} 次</text>
          <text class="po-status">{{ s.lastPrice != null ? fmtMoney(s.lastPrice) : '—' }}</text>
        </view>
        <view class="po-goods">
          <image
            v-if="s.sourceImage"
            class="po-img"
            :src="s.sourceImage"
            mode="aspectFill"
            lazy-load
            @click="previewImg(s.sourceImage)"
          />
          <view v-else class="po-img"></view>
          <view class="po-goods-main">
            <view class="po-goods-title">{{ s.title || '货源商品' }}</view>
            <view class="po-goods-sub">
              <text v-if="s.sourceSpec">{{ s.sourceSpec }} · </text>
              <text>商品 {{ s.sourceItemId || '—' }}</text>
              <text v-if="s.lastPurchaseAt"> · 最近 {{ fmtTime(s.lastPurchaseAt) }}</text>
            </view>
            <view v-if="s.sellerName" class="po-goods-sub">{{ s.sellerName }}</view>
          </view>
        </view>
        <view v-if="s.sourceUrl" class="src-link-row">
          <text class="src-link-text">{{ s.sourceUrl }}</text>
          <text class="src-btn" @click.stop="openSourceUrl(s.sourceUrl)">打开货源</text>
          <text class="src-btn ghost" @click.stop="copyText(s.sourceUrl, '货源链接')">复制链接</text>
        </view>
      </view>
    </view>

    <!-- 最近采购参考(2026-11-13,对齐安卓端):仅未录入采购时展示同商品历史采购 -->
    <view v-if="purchaseHistory.length && !links.length" class="card history-card">
      <view class="section-title">最近采购参考 · 同商品历史采购(最多 {{ purchaseHistory.length }} 条)</view>
      <view v-for="h in purchaseHistory" :key="h.id" class="po">
        <view class="po-head">
          <text class="po-platform">{{ platformLabel(h.platform) }}</text>
          <view class="po-sn-wrap">
            <text
              v-if="orderDetailUrl(h.platform, h.purchaseSn)"
              class="po-sn link"
              @click="openOrderPage(h.platform, h.purchaseSn)"
            >{{ h.purchaseSn || '#' + h.id }}</text>
            <text v-else class="po-sn">{{ h.purchaseSn || '#' + h.id }}</text>
            <text v-if="h.purchaseSn" class="copy-tag" @click.stop="copyText(h.purchaseSn, '采购单号')">复制</text>
          </view>
          <text class="po-status">{{ poStatusLabel(h.poStatus) }}</text>
        </view>
        <view class="po-meta">
          <text class="po-amt">金额 {{ fmtMoney(h.paymentAmount) }}</text>
          <text v-if="h.sellerName" class="po-meta-item">{{ h.sellerName }}</text>
          <text v-if="h.buyerAccount" class="po-meta-item">买:{{ h.buyerAccount }}</text>
        </view>
        <view class="po-meta muted">
          <text>采购时间:{{ fmtTime(h.payAt || h.gmtCreate) }}</text>
          <text v-if="historyCount(h) > 0"> · 数量 ×{{ historyCount(h) }}</text>
        </view>
        <view v-for="(pi, j) in h.items || []" :key="j" class="po-goods">
          <image
            v-if="pi.thumbUrl || pi.picUrl"
            class="po-img"
            :src="pi.thumbUrl || pi.picUrl"
            mode="aspectFill"
            lazy-load
            @click="previewImg(pi.thumbUrl || pi.picUrl)"
          />
          <view v-else class="po-img"></view>
          <view class="po-goods-main">
            <view class="po-goods-title">{{ pi.goodsName || pi.title || '采购商品' }}</view>
            <view class="po-goods-sub">{{ pi.spec ? pi.spec + ' · ' : '' }}¥{{ pi.price ?? '—' }} × {{ pi.number || pi.num || 1 }}</view>
          </view>
        </view>
      </view>
    </view>

    <!-- 国内物流轨迹(上家→我,最新在前) -->
    <view class="card" v-if="traces.length">
      <view class="section-title">国内物流轨迹({{ traces.length }})</view>
      <view v-for="(t, i) in visibleTraces" :key="i" class="trace">
        <text class="trace-time">{{ fmtTime(t.trace_at || t.traceAt) }}</text>
        <text class="trace-desc">{{ t.description || t.company }}</text>
      </view>
      <view v-if="traces.length > 3" class="trace-toggle" @click="traceOpen = !traceOpen">
        {{ traceOpen ? '收起' : '展开全部 ' + traces.length + ' 条' }}
      </view>
    </view>

    <!-- 底部操作条(显隐规则与 web 端 831ecb6 行级判断一致;顺序:同步订单→入库→采购/编辑采购→同步采购物流)
         2026-09-22:非待采购状态无论有无采购关联均可进入采购页(删除采购后可重新添加),文案随 links 动态 -->
    <view class="action-bar">
      <button class="abtn ghost" :disabled="syncing" @click="onSync">
        {{ syncing ? '同步中…' : '同步订单' }}
      </button>
      <button
        v-if="canShip"
        class="abtn primary"
        :disabled="shipping"
        @click="onShip"
      >{{ shipping ? '入库中…' : '入库' }}</button>
      <button
        v-if="pkg.operateStatus === 'wait_process'"
        class="abtn primary"
        @click="onPurchase"
      >采购</button>
      <button
        v-if="pkg.operateStatus !== 'wait_process'"
        class="abtn ghost"
        @click="onPurchase"
      >{{ links.length ? '编辑采购' : '添加采购' }}</button>
      <button
        v-if="links.length && pkg.operateStatus !== 'wait_process'"
        class="abtn ghost"
        :disabled="logisticsSyncing"
        @click="onSyncLogistics"
      >{{ logisticsSyncing ? '物流同步中…' : '同步采购物流' }}</button>
    </view>
  </view>

  <view v-else class="page">
    <view class="empty">{{ loadError || '加载中…' }}</view>
  </view>
</template>

<script setup>
import { ref, reactive, computed, onUnmounted } from 'vue';
import { onLoad, onShow, onHide, onUnload } from '@dcloudio/uni-app';
import { getOrderDetail, getPurchaseHistory, getPriceWatchSnapshots, syncPackage, shipPackage, syncPackagePurchaseLogistics, setOrderSkuWeight } from '../../api/order.js';
import { fmtMoney, fmtTime, fmtRate, weekdayCN } from '../../utils/fmt.js';

const packageId = ref('');
const pkg = ref(null);
const items = ref([]);
const links = ref([]);
const traces = ref([]);
const suppliers = ref([]); // 历史货源(2026-12,详情接口 supplierProducts)
const purchaseHistory = ref([]); // 最近采购参考(2026-11-13,对齐安卓端)
const traceOpen = ref(false);
const infoOpen = ref(false);
const loadError = ref('');
const syncing = ref(false);
const shipping = ref(false);
const logisticsSyncing = ref(false);

// 每秒刷新的当前时间(驱动剩发倒计时秒级跳动,与 web 端 OrderProcess.vue 一致)
const nowTs = ref(Date.now());
let cdTimer = null;
function startCdTimer() {
  if (cdTimer) return;
  cdTimer = setInterval(() => { nowTs.value = Date.now(); }, 1000);
}
function stopCdTimer() {
  if (cdTimer) { clearInterval(cdTimer); cdTimer = null; }
}

// 剩发倒计时(与 web 端 OrderProcess.vue 同口径):有最晚发货时间、未交运且非取消才展示
// 2026-11 新流程:已交运/已取消无发货义务,不再显示倒计时
const showCountdown = computed(() => {
  const p = pkg.value;
  if (!p) return false;
  return !!p.shipmentDate && !p.isShipped && p.ozonStatus !== 'cancelled';
});

// 倒计时文本:cutoff = shipment_date,依赖 nowTs 每秒重算
const cd = computed(() => {
  const p = pkg.value;
  if (!p || !p.shipmentDate) return { overdue: false, text: '—' };
  const end = new Date(p.shipmentDate).getTime();
  if (isNaN(end)) return { overdue: false, text: '—' };
  const diff = end - nowTs.value;
  const abs = Math.abs(diff);
  const days = Math.floor(abs / 86400000);
  const hours = Math.floor((abs % 86400000) / 3600000);
  const mins = Math.floor((abs % 3600000) / 60000);
  const secs = Math.floor((abs % 60000) / 1000);
  const text = days > 0
    ? `${days}天${hours}小时${mins}分${secs}秒`
    : hours > 0
      ? `${hours}小时${mins}分${secs}秒`
      : `${mins}分${secs}秒`;
  return { overdue: diff < 0, text };
});

onShow(() => startCdTimer());
onHide(() => stopCdTimer());
onUnload(() => stopCdTimer());
onUnmounted(() => stopCdTimer());

// ── 标签映射(与 web 端 OrderProcess.vue OPERATE_LABELS 同步;2026-11 新状态名)──────────────
const OPERATE_LABELS = {
  wait_process: { label: '待采购', cls: 'warn' },
  wait_stock: { label: '待入库', cls: 'info' },
  wait_stick: { label: '待打单', cls: 'info' },
  wait_dispatch: { label: '待发运', cls: 'info' },
  dispatching: { label: '交运中', cls: 'info' },
  delivering: { label: '集运中', cls: 'ok' },
  signed: { label: '已签收', cls: 'ok' },
  settled: { label: '已成功', cls: 'ok' },
  returned: { label: '已退货', cls: 'warn' },
  cancelled: { label: '已取消', cls: 'err' },
};
const opTag = computed(() => {
  const p = pkg.value;
  if (!p) return { label: '—', cls: 'mute' };
  if (p.isReturned) return { label: '已退货', cls: 'err' };
  return OPERATE_LABELS[p.operateStatus] || { label: p.operateStatus || '—', cls: 'mute' };
});

// Ozon 原始状态中文释义(2026-10-13:主信息行不再裸显英文)
const OZON_LABELS = {
  awaiting_packaging: '待打包',
  awaiting_registration: '待交运',
  awaiting_deliver: '运输中',
  delivering: '派送中',
  delivered: '已送达',
  cancelled: '已取消',
  not_accepted: '未揽收',
  returned_to_seller: '已退回',
  partial_delivered: '部分送达',
  driver_pickup: '司机已揽收',
  at_warehouse: '已到仓',
};
const ozonStatusText = computed(() => {
  const p = pkg.value;
  const s = p?.ozonStatus;
  if (!s) return '—';
  return OZON_LABELS[s] || s;
});

// 质检单货件号(02131/024785 开头,与 web 端 isQcPosting 同口径):红色徽标 + 红色加粗货件号
function isQcPosting(sn) {
  const s = String(sn || '');
  return s.startsWith('02131') || s.startsWith('024785');
}

const PLATFORM_LABELS = {
  '1688': '1688',
  ali1688: '1688',
  pdd: '拼多多',
  yangkeduo: '拼多多',
  taobao: '淘宝',
  xianyu: '咸鱼',
  other: '手工(其他)',
};
function platformLabel(p) {
  return PLATFORM_LABELS[p] || p || '—';
}

const PO_STATUS_LABELS = {
  wait_pay: '待付款',
  wait_send: '待发货',
  shipped: '已发货',
  part_shipped: '部分发货',
  signed: '已签收',
  finished: '已完成',
  closed: '已关闭',
};
function poStatusLabel(s) {
  return PO_STATUS_LABELS[s] || s || '—';
}

// ── 采购单号/快递单号交互(与 web 端 orderDetailUrl/copyText 对齐)──
// 采购订单详情页链接:1688 买家订单列表带搜索词 | 拼多多订单详情页(单号缺失返回空)
function orderDetailUrl(platform, purchaseSn) {
  const sn = String(purchaseSn || '').trim();
  if (!sn) return '';
  if (platform === '1688') return `https://air.1688.com/app/ctf-page/trade-order-list/buyer-order-list.html?word=${encodeURIComponent(sn)}`;
  if (platform === 'yangkeduo') return `https://mobile.yangkeduo.com/order.html?order_sn=${encodeURIComponent(sn)}`;
  return '';
}

// 利润展示(与 web 端 OrderProcess.vue profitLabel 同口径)
function profitLabel(p) {
  const pr = p?.profit;
  if (!pr) return '利润';
  if (pr.cancelled) return '利润';
  return pr.estimated === false ? '利润实' : '预估利润';
}
function profitClass(p) {
  const v = p?.profit?.profit;
  if (v == null) return 'muted';
  if (v > 0) return 'profit-pos';
  if (v < 0) return 'profit-neg';
  return 'muted';
}

// ── OGL 运费/拆包分析展示(2026-11):三种结论——拆包省钱/整件更省/不可拆只展示整件 ──
// 拆包是否省钱:后端 saving 与 saveCny 同源,这里再防御一次(saveCny<=0 视为不省)
function detailSplitSaving(sa) {
  return !!sa && sa.saving === true && (sa.saveCny || 0) > 0;
}
function detailSplitCls(pkg) {
  const sa = pkg?.splitAnalysis;
  if (!sa || !sa.splitEligible) return 'info';
  return detailSplitSaving(sa) ? 'save' : 'worse';
}
function detailSplitStatusLabel(pkg) {
  const sa = pkg?.splitAnalysis;
  if (!sa) return '';
  if (!sa.splitEligible) {
    return sa.reason === 'single_unit' ? '单件' : sa.reason === 'multi_sku' ? '多SKU' : sa.reason === 'too_many_units' ? '件数过多' : '不可拆';
  }
  return sa.operable ? '可拆包' : '已发货';
}
function detailSplitStatusCls(pkg) {
  const sa = pkg?.splitAnalysis;
  if (!sa || !sa.splitEligible) return '';
  return sa.operable ? 'active' : '';
}
function detailSplitConclusion(pkg) {
  const sa = pkg?.splitAnalysis;
  if (!sa) return '';
  if (!sa.splitEligible) return `整件OGL ${fmtMoney(sa.whole?.totalCny ?? sa.whole?.deliveryCny)}`;
  if (detailSplitSaving(sa)) return `拆${sa.packagesCount}包可省 ${fmtMoney(sa.saveCny)}`;
  return `拆${sa.packagesCount}包贵 ${fmtMoney(Math.abs(sa.saveCny || 0))},不拆比较好`;
}

// ── 商品行单件口径(2026-10-13:采购分摊按 itemId 聚合,与采购页一致)────────
const allocByItem = computed(() => {
  const map = {};
  for (const l of links.value) {
    const key = l.ozonOrderItemId ?? l.itemId;
    if (key) map[key] = (map[key] || 0) + (Number(l.allocatedAmount) || 0);
  }
  return map;
});
// 单件采购分摊(元);无分摊返回 null
function unitCostOf(it) {
  const alloc = allocByItem.value[it.id] ?? allocByItem.value[it.itemId];
  const qty = Number(it.quantity) || 0;
  if (!alloc || !qty) return null;
  return Math.round((alloc / qty) * 100) / 100;
}
// 单件毛利 = 售价×(1-16%佣金) - 单件采购(未扣国际配送,口径与采购页 pe-total 区分但直观)
function grossOf(it) {
  const unitCost = unitCostOf(it);
  const price = Number(it.price) || 0;
  if (unitCost == null || !price) return null;
  return Math.round((price * (1 - 0.16) - unitCost) * 100) / 100;
}

// 复制文本到剪贴板(uni API,H5/小程序通用)
function copyText(val, label) {
  const s = String(val || '').trim();
  if (!s) return;
  uni.setClipboardData({
    data: s,
    success: () => uni.showToast({ title: (label || '') + '已复制', icon: 'none' }),
  });
}

// 打开货源商品页(H5 新标签打开;小程序无外链能力,复制链接提示浏览器打开)
function openSourceUrl(url) {
  const u = String(url || '').trim();
  if (!u) return;
  // #ifdef H5
  window.open(u, '_blank');
  // #endif
  // #ifdef MP-WEIXIN
  uni.setClipboardData({
    data: u,
    success: () => uni.showToast({ title: '货源链接已复制,请在浏览器打开', icon: 'none' }),
  });
  // #endif
}

// 打开采购平台订单详情页(H5 新标签打开;小程序无外链能力,复制链接提示浏览器打开)
function openOrderPage(platform, purchaseSn) {
  const url = orderDetailUrl(platform, purchaseSn);
  if (!url) return;
  // #ifdef H5
  window.open(url, '_blank');
  // #endif
  // #ifdef MP-WEIXIN
  uni.setClipboardData({
    data: url,
    success: () => uni.showToast({ title: '订单页链接已复制,请在浏览器打开', icon: 'none' }),
  });
  // #endif
}

// Ozon 商品详情页链接(与价格管理页口径一致:/context/detail/id/{sku};H5 新标签,小程序复制链接)
function openGoodsPage(sku) {
  const s = String(sku || '').trim();
  if (!s) return;
  const url = `https://ozon.ru/context/detail/id/${s}`;
  // #ifdef H5
  window.open(url, '_blank');
  // #endif
  // #ifdef MP-WEIXIN
  uni.setClipboardData({
    data: url,
    success: () => uni.showToast({ title: '商品页链接已复制,请在浏览器打开', icon: 'none' }),
  });
  // #endif
}

// rFBS 退货状态中文释义(与 web 端同步)
const RETURN_STATE_LABELS = {
  Utilized: '已销毁',
  UtilizedByOzon: 'Ozon销毁',
  Utilizing: '销毁中',
  ArrivedAtWarehouse: '已到退货仓',
  MoneyReturned: '已退款',
  MoneyReturning: '退款中',
  WaitingShipment: '待寄回',
  Shipping: '退货运输中',
  ReturnedToSeller: '已退回卖家',
};
const returnState = computed(() => {
  const p = pkg.value;
  if (!p || !p.isReturned) return '';
  return RETURN_STATE_LABELS[p.returnState] || p.returnStateName || p.returnState || '退货中';
});

// 取消原因中文释义(常用,与 web 端 CANCEL_REASON_LABELS 同步)
const CANCEL_REASON_LABELS = {
  992: 'Ozon质检单',
  994: 'Ozon质检单',
  79: '客户拒收:商品不合适',
  578: '客户拒收:商品不合适',
  505: '客户取消:期限不合适',
  506: '客户取消:发现更便宜',
  504: '客户取消',
  508: '客户取消',
  710: '客户取消',
  502: '客户取消',
  503: '客户取消',
  537: '客户未取货',
  665: '客户未取货',
  686: '卖家未按时发货',
  402: '卖家取消:其他',
  586: '客户拒收:错发商品',
  20: '客户拒收:缺件',
  512: '无法送达',
  533: '无法送达',
  937: '无法送达',
  587: '客户拒收:对商品质量不满意',
  984: '客户拒收:对商品质量不满意',
  678: '不符合承运商要求',
  940: '货件未通过海关清关',
  684: '买家未提供护照数据',
};
const isCancelled = computed(() => pkg.value?.operateStatus === 'cancelled');
const cancelReasonText = computed(() => {
  const p = pkg.value;
  if (!p) return '';
  return CANCEL_REASON_LABELS[p.cancelReasonId] || p.cancelReason || '';
});

// 入库按钮显隐:仅待入库且 Ozon 可入库(与 web 端一致;2026-11 必须先采购后入库)
// 2026-11-03:awaiting_registration/awaiting_deliver 已在 Ozon 后台流转,后端幂等返回已入库并推进本地
const STOCKABLE_OZON_STATUSES = ['awaiting_packaging', 'awaiting_registration', 'awaiting_deliver'];
const canShip = computed(() => {
  const p = pkg.value;
  if (!p) return false;
  return p.operateStatus === 'wait_stock' && STOCKABLE_OZON_STATUSES.includes(p.ozonStatus);
});

const visibleTraces = computed(() => (traceOpen.value ? traces.value : traces.value.slice(0, 3)));

// ── 数据加载 ────────────────────────────────────────────────
async function loadDetail() {
  loadError.value = '';
  try {
    const d = await getOrderDetail(packageId.value);
    pkg.value = d?.package || null;
    items.value = d?.items || [];
    links.value = d?.purchaseLinks || [];
    traces.value = d?.traces || [];
    suppliers.value = d?.supplierProducts || [];
    if (!pkg.value) loadError.value = '包裹不存在';
  } catch (e) {
    loadError.value = e.message || '加载失败';
  }
  loadPurchaseHistory(); // 最近采购参考(2026-11-13,对齐安卓端;异步不阻塞详情)
  loadPriceWatchSnapshots(); // 跟卖快照异步加载,不阻塞详情
}

// 加载同商品历史采购(仅未录入采购时展示,最多 5 条)
async function loadPurchaseHistory() {
  try {
    const r = await getPurchaseHistory(packageId.value);
    purchaseHistory.value = r || [];
  } catch (e) {
    purchaseHistory.value = [];
  }
}

// 历史采购商品总数量
function historyCount(h) {
  return (h.items || []).reduce((s, it) => s + (Number(it.number || it.num || 1) || 0), 0);
}

// ── 订单商品跟卖快照(2026-11,与安卓 2026-10-30 三行展示对齐)────────
// 查询"下单后最近一次快照";失败静默,不影响订单详情
const pwSnap = reactive({});
async function loadPriceWatchSnapshots() {
  const skus = [...new Set((items.value || []).map((it) => String(it.sku || '').trim()).filter(Boolean))];
  if (!skus.length) return;
  try {
    const r = await getPriceWatchSnapshots(
      skus.map((sku) => ({ sku, after: pkg.value?.inProcessAt || null }))
    );
    const map = r?.map || {};
    for (const sku of skus) {
      if (map[sku]) pwSnap[sku] = map[sku];
    }
  } catch (e) {
    /* 快照查询失败静默 */
  }
}
function rankText(s) {
  if (!s) return '—';
  const rank = s.my_rank;
  const sellerCount = Number(s.seller_count) || 0;
  return rank != null ? '#' + rank + '/' + (sellerCount + 1) : '—';
}
function isCheapest(s) {
  return Number(s?.is_cheapest) === 1;
}
function gapDiff(s, key) {
  const my = Number(s?.my_price);
  const base = key === 'min' ? Number(s?.min_price) : Number(s?.median_price);
  if (s == null || my == null || base == null || isNaN(my) || isNaN(base)) return null;
  if (key === 'min' && s.gap_abs != null) return Number(s.gap_abs);
  return Math.round((my - base) * 100) / 100;
}
function gapCls(s, key) {
  const diff = gapDiff(s, key);
  if (diff == null || diff === 0) return '';
  return diff > 0 ? 'pw-red' : 'pw-green';
}
function gapText(s, key) {
  const diff = gapDiff(s, key);
  if (diff == null) return '';
  const label = key === 'min' ? '最低' : '中位';
  const base = key === 'min' ? Number(s?.min_price) : Number(s?.median_price);
  let pct = key === 'min' && s.gap_pct != null ? Number(s.gap_pct) : null;
  if (pct == null && base > 0 && diff !== 0) pct = Math.round((diff / base) * 1000) / 10;
  if (diff > 0) return '比' + label + '高 +' + diff.toFixed(2) + (pct != null ? '(+' + pct + '%)' : '');
  if (diff < 0) return '比' + label + '低 -' + (-diff).toFixed(2) + (pct != null ? '(' + pct + '%)' : '');
  return '与' + label + '持平';
}

// ── 操作 ────────────────────────────────────────────────────
function notifyListRefresh() {
  // 通知订单列表页刷新(tab 计数 + 列表)
  uni.$emit('orders-refresh');
}

// 同步订单:按单号直查 Ozon 拉最新状态 + 强拉应计(无时间窗口限制)
// toast 口径与 web 端 onSyncPackage 一致:订单/应计/状态流转(statusX 为 {ozon, operate} 对象)
async function onSync() {
  if (syncing.value) return;
  syncing.value = true;
  try {
    const r = await syncPackage(packageId.value);
    const parts = ['订单' + (r?.orderSynced ? '已同步' : '未更新')];
    if (r?.accrualRows != null) parts.push('应计 ' + r.accrualRows + ' 行');
    if (r?.statusBefore && r?.statusAfter) {
      const before = r.statusBefore.ozon + '/' + r.statusBefore.operate;
      const after = r.statusAfter.ozon + '/' + r.statusAfter.operate;
      if (before !== after) parts.push('状态 ' + before + ' → ' + after);
    }
    uni.showToast({ title: '同步完成:' + parts.join(' · '), icon: 'none', duration: 2500 });
    await loadDetail();
    notifyListRefresh();
  } catch (e) {
    /* 错误 toast 已由 request.js 统一弹出 */
  } finally {
    syncing.value = false;
  }
}

// 入库:向 Ozon 确认全部商品为一个货件(不拆分);已入库幂等返回 alreadyShipped
// 仅当存在数量≥2的商品时二次确认(防多件误发);全部单件直接入库
// 2026-10-23:搁置订单先二次确认再操作(保持搁置标记)
function onShip() {
  if (shipping.value) return;
  const p = pkg.value;
  const doShip = async () => {
    shipping.value = true;
    try {
      const r = await shipPackage(packageId.value);
      uni.showToast({ title: r?.alreadyShipped ? '该包裹已入库过' : '入库成功', icon: 'none' });
      await loadDetail();
      notifyListRefresh();
    } catch (e) {
      /* 已 toast */
    } finally {
      shipping.value = false;
    }
  };
  // 搁置订单二次确认(2026-10-23)
  const confirmIgnored = () => new Promise((resolve) => {
    uni.showModal({
      title: '搁置订单操作确认',
      content: '该订单当前为【已搁置】状态，确认继续入库吗？',
      confirmText: '确认操作',
      success: (res) => resolve(res.confirm),
      fail: () => resolve(false),
    });
  });
  const multiQty = items.value.some((it) => (Number(it.quantity) || 0) >= 2);
  const qty = items.value.reduce((s, it) => s + (Number(it.quantity) || 0), 0);
  const confirmAndDoShip = () => {
    if (!multiQty) return doShip();
    uni.showModal({
      title: '入库确认',
      content:
        '货件 ' + p.postingNumber + '\n含数量≥2的商品(共 ' + qty + ' 件),将向 Ozon 确认全部商品为一个货件(不拆分)。',
      confirmText: '入库',
      success: (res) => res.confirm && doShip(),
    });
  };
  if (p && p.isIgnored) {
    confirmIgnored().then((ok) => ok && confirmAndDoShip());
  } else {
    confirmAndDoShip();
  }
}

// 同步采购物流:该包裹全部关联采购单补单号 + 拉轨迹(强制刷新)
async function onSyncLogistics() {
  if (logisticsSyncing.value) return;
  logisticsSyncing.value = true;
  try {
    const r = await syncPackagePurchaseLogistics(packageId.value);
    const n = Array.isArray(r?.results) ? r.results.length : 0;
    uni.showToast({ title: '已同步 ' + n + ' 个采购单物流', icon: 'none' });
    await loadDetail();
    notifyListRefresh();
  } catch (e) {
    /* 已 toast */
  } finally {
    logisticsSyncing.value = false;
  }
}

// 打开采购页(待处理=新增采购;非待处理=管理已有采购:改分摊/删除,任务4)
function onPurchase() {
  uni.navigateTo({ url: '/pages/purchase/index?id=' + packageId.value });
}

function previewImg(url) {
  if (!url) return;
  uni.previewImage({ urls: [url] });
}

// 设置/清除本系统商品重量(2026-11):blur/回车触发,留空=清除;保存后刷新详情联动重量/利润
async function saveSkuWeight(it, e) {
  if (!it.sku) {
    uni.showToast({ title: '该商品无 SKU,无法维护重量', icon: 'none' });
    return;
  }
  const raw = String(e.detail.value ?? '').trim();
  let weightG = null;
  if (raw !== '') {
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0) {
      uni.showToast({ title: '重量必须为非负数字', icon: 'none' });
      return;
    }
    weightG = v;
  }
  if ((weightG ?? null) === (it.customWeightG ?? null)) return; // 无变化
  try {
    await setOrderSkuWeight(it.sku, weightG);
    it.customWeightG = weightG;
    uni.showToast({ title: weightG != null ? `已设置 ${weightG}g` : '已清除本系统重量', icon: 'none' });
    loadDetail(); // 刷新包裹重量/利润/OGL 运费分析
  } catch (e2) {
    /* request.js 已 toast */
  }
}

onLoad((opts) => {
  packageId.value = String((opts && opts.id) || '');
  loadDetail();
});

// 从采购页返回时刷新详情(改分摊/删除会改变采购关联与金额)
onShow(() => {
  if (pkg.value) loadDetail();
});
</script>

<style scoped>
.page {
  padding: 24rpx 24rpx 200rpx;
}

.card {
  background: #ffffff;
  border-radius: 18rpx;
  padding: 24rpx;
  margin-bottom: 20rpx;
}
/* 最近采购参考(2026-11-13,对齐安卓端黄色参考卡) */
.history-card {
  background: #fffbe6;
  border: 1rpx solid #ffe58f;
}

/* 历史货源(2026-12,浅蓝参考卡) */
.source-card {
  background: #f7fbff;
  border: 1rpx solid #d6e7ff;
}

.primary-tag {
  font-size: 20rpx;
  color: #0b7a2d;
  background: #e8ffea;
  padding: 2rpx 10rpx;
  border-radius: 8rpx;
  margin-right: 12rpx;
}

.src-count {
  font-size: 20rpx;
  color: #d97706;
  background: #fff7e6;
  padding: 2rpx 10rpx;
  border-radius: 8rpx;
}

.src-link-row {
  display: flex;
  align-items: center;
  margin-top: 12rpx;
  background: #ffffff;
  border: 1rpx solid #d6e7ff;
  border-radius: 10rpx;
  padding: 10rpx 14rpx;
}

.src-link-text {
  flex: 1;
  min-width: 0;
  font-size: 20rpx;
  color: #86909c;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.src-btn {
  flex-shrink: 0;
  margin-left: 12rpx;
  padding: 6rpx 18rpx;
  font-size: 22rpx;
  color: #ffffff;
  background: #165dff;
  border-radius: 8rpx;
}

.src-btn.ghost {
  color: #165dff;
  background: #eef4ff;
}

.head-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  margin-bottom: 12rpx;
}

.store {
  font-size: 24rpx;
  color: #165dff;
  background: #eef4ff;
  padding: 4rpx 12rpx;
  border-radius: 8rpx;
  margin-right: auto;
}

.posting {
  font-size: 26rpx;
  color: #1f2329;
  font-family: 'Courier New', monospace;
}

/* 头部右侧剩发倒计时(2026-10-13):默认琥珀色,超时红色 */
.countdown-badge {
  margin-left: auto;
  flex-shrink: 0;
  font-size: 20rpx;
  color: #b45309;
  background: #fff7e6;
  border: 1rpx solid #f0d9a8;
  border-radius: 999rpx;
  padding: 4rpx 14rpx;
  font-variant-numeric: tabular-nums;
}
.countdown-badge.overdue {
  color: #d93026;
  background: #ffece8;
  border-color: #f5b5ae;
  font-weight: 600;
}

/* 质检单货件号(02131/024785 开头):红色加粗显著展示 */
.posting.qc {
  color: #d93026;
  font-weight: 700;
}

/* 复制小图标:紧贴货件号右侧,灰色点击区 */
.copy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-left: 4rpx;
  padding: 4rpx;
  color: #86909c;
  vertical-align: middle;
}
.copy-btn:active { color: #0064f9; }

.qc-badge {
  flex-shrink: 0;
  font-size: 20rpx;
  color: #d93026;
  border: 2rpx solid #d93026;
  border-radius: 6rpx;
  padding: 0 8rpx;
  line-height: 36rpx;
  margin-right: 8rpx;
  font-weight: 700;
}

.split-badge {
  font-size: 20rpx;
  padding: 2rpx 10rpx;
  border-radius: 6rpx;
  margin-left: 10rpx;
}

.split-badge.child {
  color: #b45309;
  background: #fff7e6;
}

.split-badge.mother {
  color: #4338ca;
  background: #eef2ff;
}

.op-tag {
  font-size: 22rpx;
  padding: 4rpx 14rpx;
  border-radius: 999rpx;
}

.op-warn { color: #d97706; background: #fff7e6; }
.op-info { color: #165dff; background: #eef4ff; }
.op-ok { color: #00b42a; background: #e8ffea; }
.op-err { color: #f53f3f; background: #ffece8; }
.op-mute { color: #86909c; background: #f2f3f5; }

/* 搁置徽章与状态徽标并排显示 */
.tag-group {
  display: flex;
  align-items: center;
  gap: 8rpx;
}
.tag-group .op-tag {
  margin-left: 0;
}

.tags-line {
  display: flex;
  flex-wrap: wrap;
  margin-bottom: 8rpx;
}

.tag-chip {
  font-size: 20rpx;
  color: #4e5969;
  background: #f2f3f5;
  padding: 2rpx 12rpx;
  border-radius: 999rpx;
  margin-right: 10rpx;
  margin-bottom: 8rpx;
}

/* 利润概览条(2026-10-13):订单金额/采购合计/利润/成本利润率 四列一屏可见 */
.profit-strip {
  display: flex;
  margin-top: 16rpx;
  background: #f7f9fc;
  border-radius: 12rpx;
  padding: 16rpx 12rpx;
}
.profit-cell {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  min-width: 0;
}
.profit-cell + .profit-cell {
  border-left: 1rpx solid #e8ebf0;
}
.profit-k {
  font-size: 20rpx;
  color: #86909c;
}
.profit-v {
  margin-top: 4rpx;
  font-size: 27rpx;
  font-weight: 600;
  color: #1f2329;
  font-variant-numeric: tabular-nums;
}

/* 主信息:单列展示 */
.info-list {
  margin-top: 8rpx;
  padding-top: 16rpx;
  border-top: 1rpx solid #f2f3f5;
}

.info-row {
  display: flex;
  align-items: baseline;
  padding: 10rpx 0;
  border-bottom: 1rpx solid #f7f8fa;
}

.info-row:last-child {
  border-bottom: none;
}

.info-row .k {
  width: 160rpx;
}

.info-row .v {
  flex: 1;
  font-size: 26rpx;
}

/* 周几后缀(浅灰) */
.weekday {
  color: #86909c;
  font-size: 24rpx;
}

/* 剩发倒计时 */
.info-row .countdown {
  color: #d97706;
  font-variant-numeric: tabular-nums;
}

.info-row.overdue .v,
.v.overdue {
  color: #f53f3f;
}

/* 折叠区 */
.info-more {
  margin-top: 12rpx;
  border-top: 1rpx solid #f7f8fa;
  padding-top: 12rpx;
}

.info-more-toggle {
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 24rpx;
  color: #165dff;
  padding: 8rpx 0;
}

.info-more-arrow {
  margin-left: 8rpx;
  font-size: 26rpx;
  transition: transform 0.2s;
  display: inline-block;
}

.info-more-arrow.open {
  transform: rotate(90deg);
}

/* 信息网格(折叠区内部,保留双列) */
.info-grid {
  display: flex;
  flex-wrap: wrap;
  padding-top: 8rpx;
}

.info-item {
  width: 100%;
  display: flex;
  align-items: baseline;
  padding: 8rpx 0;
  border-bottom: 1rpx solid #f7f8fa;
}

.info-item:last-child {
  border-bottom: none;
}

.k {
  font-size: 24rpx;
  color: #86909c;
  width: 140rpx;
  flex-shrink: 0;
}

.v {
  font-size: 24rpx;
  color: #1f2329;
  flex: 1;
  word-break: break-all;
}

/* 利润颜色:正绿/负红/零灰(与 orders 列表页同口径) */
.v.profit-pos { color: #00b42a; }
.v.profit-neg { color: #f53f3f; }
.v.muted { color: #86909c; }

.strong {
  font-weight: 600;
}

.section-title {
  font-size: 28rpx;
  font-weight: 600;
  color: #1f2329;
  margin-bottom: 16rpx;
}

/* OGL 运费/拆包分析(2026-11):绿=拆包省,橙=拆包贵,灰=不可拆只展示整件 */
.split-analysis-card.split-card-save {
  border: 1rpx solid #b7f0c0;
  background: #f8fef9;
}
.split-analysis-card.split-card-worse {
  border: 1rpx solid #fed7aa;
  background: #fffaf5;
}
.split-analysis-card.split-card-info {
  border: 1rpx solid #e5e6eb;
  background: #fafbfc;
}
.split-status {
  margin-left: 12rpx;
  font-size: 20rpx;
  font-weight: 500;
  color: #86909c;
  padding: 2rpx 14rpx;
  border-radius: 999rpx;
  background: #f2f3f5;
}
.split-status.active {
  color: #0b7a2d;
  background: #d3f5d9;
}
.split-save-head {
  margin-bottom: 14rpx;
}
.split-save-big {
  font-size: 30rpx;
  font-weight: 800;
}
.split-big-save {
  color: #0b7a2d;
}
.split-big-worse {
  color: #d97706;
}
.split-big-info {
  color: #4e5969;
}
.split-block {
  border-radius: 12rpx;
  padding: 14rpx 16rpx;
  margin-top: 12rpx;
}
.split-block.whole {
  background: #f2f3f5;
}
.split-block.best {
  background: #e8ffea;
}
.split-block-title {
  font-size: 24rpx;
  font-weight: 600;
  color: #1f2329;
  margin-bottom: 6rpx;
}
.split-pkg {
  margin-top: 8rpx;
}
.split-pkg-head {
  font-size: 22rpx;
  color: #374151;
}
.split-formula {
  font-size: 22rpx;
  color: #0b7a2d;
  font-family: monospace;
  margin-top: 2rpx;
}
.split-block.whole .split-formula {
  color: #4e5969;
}
.split-total {
  margin-top: 10rpx;
  padding-top: 8rpx;
  border-top: 1rpx dashed #7dd68c;
  font-size: 24rpx;
  font-weight: 700;
  color: #0b7a2d;
  font-family: monospace;
}

.muted-line {
  font-size: 24rpx;
  color: #a6abb3;
}

/* 产品行 */
.prod {
  display: flex;
  align-items: flex-start;
  padding: 14rpx 0;
  border-bottom: 1rpx solid #f7f8fa;
}

.prod:last-child {
  border-bottom: none;
}

.prod-img {
  width: 180rpx;
  height: 180rpx;
  border-radius: 12rpx;
  background: #f2f3f5;
  flex-shrink: 0;
}

.prod-main {
  flex: 1;
  margin-left: 16rpx;
  overflow: hidden;
}

.prod-title {
  font-size: 27rpx;
  color: #1f2329;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}

.prod-sub {
  margin-top: 4rpx;
  font-size: 22rpx;
  color: #86909c;
}
.prod-alloc {
  color: #4e5969;
}
.prod-gross {
  font-weight: 600;
}

/* 本系统重量维护(2026-11):行内输入,留空=清除(回退 Ozon 重量) */
.prod-weight {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6rpx;
}
.prod-weight .pw-label {
  color: #4e5969;
}
.weight-input {
  width: 140rpx;
  height: 44rpx;
  padding: 0 12rpx;
  border: 1rpx solid #d1d5db;
  border-radius: 8rpx;
  font-size: 22rpx;
  color: #1f2329;
  background: #fff;
  text-align: right;
}
.weight-unit {
  font-size: 20rpx;
  color: #86909c;
}
.weight-ozon {
  font-size: 20rpx;
  color: #a6abb3;
}

/* 跟卖快照(2026-11):浅灰底圆角,三行对比 排名/最低价/中位数 */
.prod-pw {
  margin-top: 8rpx;
  padding: 10rpx 12rpx;
  border-radius: 8rpx;
  background: #f8fafc;
  font-size: 21rpx;
  color: #6b7280;
}
.pw-line {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  margin-top: 2rpx;
}
.pw-line:first-child {
  margin-top: 0;
}
.pw-label {
  color: #86909c;
  margin-right: 8rpx;
  flex-shrink: 0;
}
.pw-rank {
  font-weight: 600;
  color: #1f2329;
}
.pw-pos {
  color: #16a34a;
}
.pw-val {
  font-weight: 600;
  color: #1f2329;
  margin-right: 8rpx;
}
.pw-gap {
  font-weight: 600;
}
.pw-red {
  color: #dc2626;
}
.pw-green {
  color: #16a34a;
}

.prod-qty {
  font-size: 26rpx;
  color: #4e5969;
  margin-left: 12rpx;
  flex-shrink: 0;
}

/* 采购关联 */
.po {
  padding: 16rpx 0;
  border-bottom: 1rpx solid #f7f8fa;
}

.po:last-child {
  border-bottom: none;
}

.po-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
}

.po-platform {
  font-size: 22rpx;
  color: #165dff;
  background: #eef4ff;
  padding: 2rpx 12rpx;
  border-radius: 8rpx;
  margin-right: 12rpx;
}

.po-sn {
  font-size: 24rpx;
  color: #1f2329;
  font-family: 'Courier New', monospace;
}

/* 采购单号/快递单号可交互:蓝色链接样式 */
.link {
  color: #296ef6;
  text-decoration: underline;
}

.po-sn-wrap {
  display: flex;
  align-items: center;
  flex: 1;
  min-width: 0;
}

/* 复制小标签 */
.copy-tag {
  flex-shrink: 0;
  margin-left: 12rpx;
  padding: 2rpx 12rpx;
  font-size: 20rpx;
  color: #666;
  border: 1rpx solid #d5d9e0;
  border-radius: 8rpx;
  background: #f7f8fa;
}

.po-status {
  margin-left: auto;
  font-size: 22rpx;
  color: #4e5969;
}

.po-meta {
  display: flex;
  flex-wrap: wrap;
  margin-top: 10rpx;
  font-size: 22rpx;
  color: #86909c;
}
.po-meta.muted {
  color: #a6abb3;
}

.po-amt {
  color: #1f2329;
  margin-right: 16rpx;
}

.po-meta-item {
  margin-right: 16rpx;
}

.po-goods {
  display: flex;
  align-items: center;
  margin-top: 12rpx;
}

.po-img {
  width: 80rpx;
  height: 80rpx;
  border-radius: 10rpx;
  background: #f2f3f5;
  flex-shrink: 0;
}

.po-goods-main {
  flex: 1;
  margin-left: 14rpx;
  overflow: hidden;
}

.po-goods-title {
  font-size: 24rpx;
  color: #1f2329;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.po-goods-sub {
  margin-top: 4rpx;
  font-size: 21rpx;
  color: #86909c;
}

.po-logi {
  margin-top: 12rpx;
  font-size: 22rpx;
  color: #4e5969;
  background: #f7f8fa;
  border-radius: 8rpx;
  padding: 8rpx 14rpx;
}

.po-logi-company {
  margin-right: 12rpx;
}

.po-logi-no {
  font-family: 'Courier New', monospace;
}

/* 轨迹 */
.trace {
  display: flex;
  padding: 10rpx 0;
  border-bottom: 1rpx solid #f7f8fa;
}

.trace:last-child {
  border-bottom: none;
}

.trace-time {
  font-size: 21rpx;
  color: #86909c;
  font-family: 'Courier New', monospace;
  flex-shrink: 0;
  margin-right: 16rpx;
}

.trace-desc {
  font-size: 23rpx;
  color: #4e5969;
  flex: 1;
}

.trace-toggle {
  margin-top: 12rpx;
  text-align: center;
  font-size: 23rpx;
  color: #165dff;
}

/* 底部操作条 */
.action-bar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 20;
  display: flex;
  background: #ffffff;
  padding: 16rpx 24rpx calc(16rpx + env(safe-area-inset-bottom));
  box-shadow: 0 -4rpx 16rpx rgba(0, 0, 0, 0.06);
}

.abtn {
  flex: 1;
  margin: 0 8rpx;
  height: 80rpx;
  line-height: 80rpx;
  font-size: 27rpx;
  border-radius: 14rpx;
  background: #f2f3f5;
  color: #4e5969;
  padding: 0;
}

.abtn::after {
  border: none;
}

.abtn.primary {
  background: #165dff;
  color: #ffffff;
}

.abtn[disabled] {
  opacity: 0.6;
  color: #4e5969;
}

.abtn.primary[disabled] {
  color: #ffffff;
}

.empty {
  text-align: center;
  padding: 120rpx 0;
  color: #a6abb3;
  font-size: 26rpx;
}
</style>
