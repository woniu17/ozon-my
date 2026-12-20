<template>
  <view class="page">
    <!-- 顶部 Tab:待处理 / 全部 -->
    <view class="tabs">
      <view class="tab" :class="{ on: tab === 'pending' }" @click="switchTab('pending')">待处理</view>
      <view class="tab" :class="{ on: tab === 'all' }" @click="switchTab('all')">全部</view>
    </view>

    <!-- 工具栏:刷新 + 联系方式配置 -->
    <view class="toolbar">
      <view class="toolbar-title">{{ tab === 'pending' ? '发运清单 · 待处理' : '发运清单 · 全部' }}</view>
      <view class="toolbar-actions">
        <view class="tool-btn" @click="refresh">刷新</view>
        <view class="tool-btn primary" @click="openContactConfig">联系方式配置</view>
      </view>
    </view>

    <!-- 加载/空态 -->
    <view v-if="(loading || historyLoading) && !listRows.length" class="empty">加载中…</view>
    <view v-else-if="loaded && !listRows.length" class="empty">
      {{ tab === 'pending' ? '暂无进行中的发运' : '暂无发运记录' }}
    </view>

    <!-- 待处理列表:按配送方式分组的发运卡 -->
    <view v-else-if="tab === 'pending'" class="method-group" v-for="(g, gi) in methodGroups" :key="gi">
      <view v-for="row in g.rows" :key="g.methodKey + '-' + row.id" class="carriage-card">
        <!-- 占位卡(可创建发运) -->
        <template v-if="row.is_placeholder">
          <view class="card-head">
            <view class="store-name">{{ row.store_name }}</view>
            <view class="status-tag create-tag">可创建</view>
          </view>
          <view class="card-body">
            <view class="dm-name">{{ row.delivery_method_name || row.delivery_method_id }}</view>
            <view v-if="row.timeslot" class="row-sub">{{ row.timeslot }}</view>
            <view class="row-sub">{{ row.departure_date || '—' }}</view>
          </view>
          <view class="card-foot">
            <view class="count count-link" @click="onViewPostings(row)">
              {{ row.postings_count }} 个货件
              <text v-if="row.deadline_24h_count" class="dl-badge">24h内 {{ row.deadline_24h_count }} 件</text>
              <text v-if="row.deadline_overdue_count" class="dl-badge overdue">超时 {{ row.deadline_overdue_count }} 件</text>
            </view>
            <view class="btn primary sm" @click="openCreate(row)">创建发运</view>
          </view>
        </template>

        <!-- 普通发运卡 -->
        <template v-else>
          <view class="card-head">
            <view class="store-name">{{ row.store_name }}</view>
            <view class="status-tag" :class="'st-' + row.status">{{ carriageStatusLabel(row.status) }}</view>
          </view>
          <view class="card-body">
            <view class="label-id">#{{ row.id }}</view>
            <view class="dm-name">{{ row.delivery_method_name || row.delivery_method_id }}</view>
            <view v-if="row.warehouse_name || row.warehouse_city" class="row-sub">
              {{ row.warehouse_name || '' }}{{ row.warehouse_city ? ' · ' + row.warehouse_city : '' }}
            </view>
            <view class="row-sub">{{ row.departure_date || '—' }}</view>
          </view>
          <view class="card-foot">
            <view class="count count-link" @click="onViewPostings(row)">
              {{ row.postings_count }} 个货件
              <text v-if="row.deadline_24h_count" class="dl-badge">24h内 {{ row.deadline_24h_count }} 件</text>
              <text v-if="row.deadline_overdue_count" class="dl-badge overdue">超时 {{ row.deadline_overdue_count }} 件</text>
              <text v-if="row.printed" class="printed-mark">已打印</text>
            </view>
            <view class="ops">
              <view class="btn ghost sm" @click="openDetail(row)">详情</view>
              <view
                class="btn ghost sm"
                :class="{ disabled: !canPrint(row) }"
                @click="canPrint(row) && onPreview(row)"
              >预览</view>
              <view
                class="btn primary sm"
                :class="{ disabled: !canPrint(row) }"
                @click="canPrint(row) && onPrint(row)"
              >打印</view>
            </view>
          </view>
        </template>
      </view>
    </view>

    <!-- 全部列表:进行中(不含待创建) + 已完成历史 -->
    <view v-else class="method-group">
      <view v-for="row in allRows" :key="'a-' + row.store_id + '-' + row.id + '-' + (row.from_history ? 'h' : 'p')" class="carriage-card">
        <view class="card-head">
          <view class="store-name">{{ row.store_name || ('店铺 ' + row.store_id) }}</view>
          <view class="status-tag" :class="'st-' + row.status">{{ row.status_label || carriageStatusLabel(row.status) }}</view>
        </view>
        <view class="card-body">
          <view class="label-id">#{{ row.id }}</view>
          <view v-if="row.tracking_number" class="tracking-no">
            <view v-for="(tn, i) in row.tracking_number.split(',')" :key="i">{{ i === 0 ? 'OGL 快递单号 ' : '' }}{{ tn }}</view>
          </view>
          <view class="dm-name">{{ row.delivery_method_name || row.delivery_method_id }}</view>
          <view v-if="row.warehouse_name || row.warehouse_city" class="row-sub">
            {{ row.warehouse_name || '' }}{{ row.warehouse_city ? ' · ' + row.warehouse_city : '' }}
          </view>
          <view class="row-sub">{{ row.departure_date || '—' }}</view>
        </view>
        <view class="card-foot">
          <view class="count count-link" @click="onViewPostings(row)">
            {{ row.postings_count }} 个货件
            <text v-if="row.deadline_24h_count" class="dl-badge">24h内 {{ row.deadline_24h_count }} 件</text>
            <text v-if="row.deadline_overdue_count" class="dl-badge overdue">超时 {{ row.deadline_overdue_count }} 件</text>
            <text v-if="row.printed" class="printed-mark">已打印</text>
          </view>
          <view class="ops">
            <view class="btn ghost sm" @click="openDetail(row)">详情</view>
            <!-- 已完成历史快照只读,不提供打印/预览 -->
            <template v-if="!row.from_history">
              <view class="btn ghost sm" :class="{ disabled: !canPrint(row) }" @click="canPrint(row) && onPreview(row)">预览</view>
              <view class="btn primary sm" :class="{ disabled: !canPrint(row) }" @click="canPrint(row) && onPrint(row)">打印</view>
            </template>
          </view>
        </view>
      </view>
    </view>

    <!-- 创建发运弹窗(2026-11-02:参考详情弹窗,展示将自动进入发运的货件列表+状态) -->
    <view v-if="createModal.open" class="mask" @click="createModal.open = false">
      <view class="sheet create-sheet" @click.stop>
        <view class="sheet-title">创建发运</view>
        <view class="form-row">
          <text class="form-label">店铺</text>
          <text class="form-value">{{ createModal.storeName }}</text>
        </view>
        <view class="form-row">
          <text class="form-label">配送方式</text>
          <text class="form-value">{{ createModal.deliveryMethodName }}</text>
        </view>
        <view class="form-row">
          <text class="form-label">发运日期</text>
          <picker mode="date" :value="createModal.departureDate" @change="createModal.departureDate = $event.detail.value">
            <view class="picker-value">{{ createModal.departureDate || '选择日期' }}</view>
          </picker>
        </view>

        <view class="detail-section create-postings-section">
          <view class="section-head">
            <text class="section-name">将进入发运的货件</text>
            <text v-if="createModal.loading" class="section-hint">加载中…</text>
            <text v-else class="section-hint">共 {{ createModal.postings.length }} 件</text>
          </view>
          <view v-if="createModal.loading" class="empty small">加载中…</view>
          <view v-else-if="!createModal.postings.length" class="empty small">该配送方式下暂无待发运货件</view>
          <scroll-view v-else scroll-y class="create-postings-scroll">
            <view class="posting-list">
              <view v-for="p in createModal.postings" :key="p.posting_number" class="posting-item">
                <view class="posting-main">
                  <view class="posting-number mono">{{ p.posting_number }}</view>
                  <view class="posting-tags">
                    <text class="posting-status" :class="(postingStatusMeta(p.operate_status) || {}).cls || 'st-muted'">
                      {{ postingStatusText(p) }}
                    </text>
                  </view>
                  <view class="posting-products">
                    <view v-for="it in p.products || []" :key="it.sku || it.offer_id || it.name" class="posting-product">
                      <image v-if="it.image_url" class="posting-img" :src="it.image_url" mode="aspectFill" />
                      <view v-else class="posting-img placeholder-img" />
                      <text class="posting-name">{{ it.name || it.offer_id || it.sku }}</text>
                      <text class="posting-qty">×{{ it.quantity ?? '' }}</text>
                    </view>
                  </view>
                </view>
                <view class="posting-ops">
                  <text
                    v-if="postingDeadlineVisible(p)"
                    class="ship-deadline"
                    :class="{ urgent: isDeadlineUrgent(p.shipment_date), overdue: isDeadlineOverdue(p.shipment_date) }"
                  >
                    {{ isDeadlineOverdue(p.shipment_date) ? '已超时' : isDeadlineUrgent(p.shipment_date) ? '24h内' : '' }}
                    {{ fmtDeadline(p.shipment_date) }}
                  </text>
                </view>
              </view>
            </view>
          </scroll-view>
        </view>

        <view class="form-hint">该配送方式下所有「已准备发运」货件将自动进入发运。</view>
        <view class="sheet-actions">
          <view class="btn ghost" @click="createModal.open = false">取消</view>
          <view class="btn primary" :class="{ disabled: createModal.creating || createModal.loading }" @click="createSubmit">
            {{ createModal.creating ? '创建中…' : '创建发运' }}
          </view>
        </view>
      </view>
    </view>

    <!-- 详情弹窗 -->
    <view v-if="detail.open" class="mask" @click="closeDetail">
      <view class="sheet detail-sheet" @click.stop>
        <view class="sheet-title">发运详情</view>

        <scroll-view scroll-y class="detail-scroll">
          <!-- 基本信息 -->
          <view class="detail-grid">
            <view class="detail-item"><text class="detail-label">店铺</text><text class="detail-value">{{ detail.storeName || '—' }}</text></view>
            <view class="detail-item"><text class="detail-label">发运 ID</text><text class="detail-value mono">#{{ detail.carriageId }}</text></view>
            <view class="detail-item"><text class="detail-label">状态</text><text class="detail-value">{{ carriageStatusLabel(detail.carriage?.status) }}</text></view>
            <view class="detail-item"><text class="detail-label">配送方式</text><text class="detail-value">{{ detail.carriage?.delivery_method_name || detail.carriage?.delivery_method_id || '—' }}</text></view>
            <view class="detail-item"><text class="detail-label">发运日期</text><text class="detail-value">{{ detail.carriage?.departure_date || '—' }}</text></view>
            <view class="detail-item"><text class="detail-label">首程类型</text><text class="detail-value">{{ detail.carriage?.first_mile_type || '—' }}</text></view>
            <view class="detail-item"><text class="detail-label">集成方式</text><text class="detail-value">{{ detail.carriage?.integration_type || '—' }}</text></view>
            <view class="detail-item"><text class="detail-label">OGL 国内集运仓快递单号</text><text class="detail-value mono">{{ detail.carriage?.tracking_number ? detail.carriage.tracking_number.split(',').join('\n') : '—' }}</text></view>
          </view>

          <!-- 货件列表 -->
          <view class="detail-section">
            <view class="section-head">
              <text class="section-name">货件列表</text>
              <text v-if="postingsEditable" class="section-hint">new 状态可增删</text>
              <view class="spacer"></view>
              <view v-if="editPostings.dirty" class="btn primary sm" :class="{ disabled: editPostings.saving }" @click="onSavePostings">
                {{ editPostings.saving ? '保存中…' : '保存货件' }}
              </view>
              <view v-if="postingsEditable" class="btn ghost sm" @click="onOpenCandidate">添加货件</view>
              <view v-if="detail.fromHistory" class="btn ghost sm" @click="onOpenCandidate">添加漏掉的订单</view>
            </view>
            <view v-if="detail.postingsLoading && !detail.postings.length" class="empty small">加载中…</view>
            <view v-else-if="!detail.postings.length" class="empty small">该发运暂无货件</view>
            <view v-else class="posting-list">
              <view v-for="p in detail.postings" :key="p.posting_number" class="posting-item">
                <view class="posting-main">
                  <view class="posting-number mono">{{ p.posting_number }}</view>
                  <view class="posting-tags">
                    <text class="posting-status" :class="(postingStatusMeta(p.operate_status) || {}).cls || 'st-muted'">
                      {{ postingStatusText(p) }}
                    </text>
                    <text v-if="p.source === 'manual'" class="cross-tag">{{ p.store_name || p.store_id || '' }}·跨店</text>
                    <text v-else class="self-tag">本店</text>
                  </view>
                  <view class="posting-products">
                    <view v-for="it in p.products || []" :key="it.sku || it.offer_id || it.name" class="posting-product">
                      <image v-if="it.image_url" class="posting-img" :src="it.image_url" mode="aspectFill" />
                      <view v-else class="posting-img placeholder-img" />
                      <text class="posting-name">{{ it.name || it.offer_id || it.sku }}</text>
                      <text class="posting-qty">×{{ it.quantity ?? '' }}</text>
                    </view>
                  </view>
                </view>
                <view class="posting-ops">
                  <text class="printed-tag" :class="p.can_print_label ? 'yes' : 'no'">{{ p.can_print_label ? '可打印' : '不可' }}</text>
                  <text v-if="postingsEditable" class="remove" @click="onRemovePosting(p)">移除</text>
                  <text v-else-if="detail.fromHistory && p.source === 'manual'" class="remove" @click="onRemoveHistoryPosting(p)">移除补记</text>
                </view>
              </view>
            </view>
          </view>

          <!-- 快递员联系方式 -->
          <view class="detail-section">
            <view class="section-head">
              <text class="section-name">快递员联系方式</text>
              <text v-if="detail.fromHistory" class="section-hint">历史快照,仅展示</text>
              <text v-else-if="!contactApplicable" class="section-hint">仅 OGL 上门取件适用</text>
            </view>
            <view v-if="!detail.fromHistory" class="form-row">
              <text class="form-label">选择配置</text>
              <picker
                :range="contactConfigNames"
                range-key="label"
                :disabled="!contactApplicable || !contactConfigs.list.length"
                @change="onSelectContactConfig($event.detail.value)"
              >
                <view class="picker-value">
                  {{ contactConfigNames[contactConfigIndex]?.label || '手动填写' }}
                </view>
              </picker>
            </view>
            <view class="form-row">
              <text class="form-label">电话 <text class="req">*</text></text>
              <input
                v-model="detail.phone"
                class="form-input"
                placeholder="快递员联系电话"
                :disabled="detail.fromHistory"
              />
            </view>
            <view class="form-row">
              <text class="form-label">下单人名称</text>
              <input
                v-model="detail.wechatNickname"
                class="form-input"
                :placeholder="'选填,默认:' + (detail.storeName || '店铺名')"
                :disabled="detail.fromHistory"
              />
            </view>
            <view class="form-row">
              <text class="form-label">地址 <text class="req">*</text></text>
              <input
                v-model="detail.comment"
                class="form-input"
                placeholder="提供给快递公司的取件地址"
                :disabled="detail.fromHistory"
              />
            </view>
            <view v-if="!detail.fromHistory" class="section-actions">
              <view class="btn ghost sm" :class="{ disabled: detail.savingContact || !contactApplicable }" @click="onSaveContact">
                {{ detail.savingContact ? '保存中…' : '保存' }}
              </view>
              <view class="btn ghost sm" :class="{ disabled: !contactApplicable }" @click="onSetAsDefault">设为默认</view>
            </view>
            <view class="form-hint">电话与地址必填(地址为提供给快递公司的取件地址);下单人名称选填默认店铺名。</view>
          </view>

          <!-- 发运操作 -->
          <view v-if="!detail.fromHistory" class="detail-actions">
            <view v-if="hasAction('approve')" class="form-row">
              <text class="form-label">容器数(可选)</text>
              <input v-model="detail.containersCount" class="form-input" type="number" placeholder="信任验收按货位发运时填写" />
            </view>
            <view class="sheet-actions">
              <view v-if="hasAction('cancel')" class="btn danger" :class="{ disabled: detail.cancelling }" @click="onCancel">
                {{ detail.cancelling ? '取消中…' : '取消发运' }}
              </view>
              <view v-if="hasAction('approve')" class="btn primary" :class="{ disabled: detail.approving }" @click="onApprove">
                {{ detail.approving ? '确认中…' : '确认发运' }}
              </view>
            </view>
          </view>
        </scroll-view>
      </view>
    </view>

    <!-- 货件列表弹窗(2026-11-02:点击卡片"货件数"快速查看) -->
    <view v-if="postingsModal.open" class="mask" @click="closePostingsModal">
      <view class="sheet postings-sheet" @click.stop>
        <view class="sheet-title">
          <text class="sheet-title-text">{{ postingsModal.title }}</text>
          <text class="sheet-close" @click="closePostingsModal">✕</text>
        </view>
        <scroll-view scroll-y class="postings-scroll">
          <view v-if="postingsModal.loading" class="empty small">加载中…</view>
          <view v-else-if="!postingsModal.postings.length" class="empty small">该发运暂无货件</view>
          <view v-else class="posting-list">
            <view v-for="p in postingsModal.postings" :key="p.posting_number" class="posting-item">
              <view class="posting-main">
                <view class="posting-number mono">{{ p.posting_number }}</view>
                <view class="posting-products">
                  <view v-for="it in p.products || []" :key="it.sku || it.offer_id || it.name" class="posting-product">
                    <image v-if="it.image_url" class="posting-img" :src="it.image_url" mode="aspectFill" />
                    <view v-else class="posting-img placeholder-img" />
                    <text class="posting-name">{{ it.name || it.offer_id || it.sku }}</text>
                    <text class="posting-qty">×{{ it.quantity ?? '' }}</text>
                  </view>
                </view>
              </view>
              <view class="posting-ops">
                <text
                  v-if="postingDeadlineVisible(p)"
                  class="ship-deadline"
                  :class="{ urgent: isDeadlineUrgent(p.shipment_date), overdue: isDeadlineOverdue(p.shipment_date) }"
                >
                  {{ isDeadlineOverdue(p.shipment_date) ? '已超时' : isDeadlineUrgent(p.shipment_date) ? '24h内' : '' }}
                  {{ fmtDeadline(p.shipment_date) }}
                </text>
                <text class="printed-tag" :class="p.can_print_label ? 'yes' : 'no'">{{ p.can_print_label ? '可打印' : '不可' }}</text>
              </view>
            </view>
          </view>
        </scroll-view>
      </view>
    </view>

    <!-- 添加货件候选弹窗(2026-11-02:本店/跨店分页 + 打单时间筛选;2026-11-08:已完成发运单补记模式) -->
    <view v-if="candidate.open" class="mask" @click="candidate.open = false">
      <view class="sheet candidate-sheet" @click.stop>
        <view class="sheet-title">{{ detail.fromHistory ? '添加漏掉的订单' : '添加货件' }}</view>

        <!-- 本店 / 跨店 切换(补记模式隐藏) -->
        <view v-if="!detail.fromHistory" class="candidate-tabs">
          <view class="candidate-tab" :class="{ on: candidate.tab === 'self' }" @click="switchCandidateTab('self')">本店货件</view>
          <view class="candidate-tab" :class="{ on: candidate.tab === 'cross' }" @click="switchCandidateTab('cross')">跨店货件</view>
        </view>
        <view v-if="detail.fromHistory" class="sheet-sub">
          <text>已完成发运单补记:本店/跨店待发运订单,仅本地关联(不推送 Ozon)</text>
        </view>

        <view v-if="candidate.tab === 'self'" class="sheet-sub">
          <text v-if="candidate.loading">加载中…</text>
          <text v-else>已准备发运、不在当前发运中的本店货件(共 {{ candidate.postings.length }} 个)</text>
        </view>

        <!-- 跨店筛选栏 -->
        <view v-else-if="candidate.tab === 'cross'" class="candidate-filter">
          <picker :range="crossStoreNames" range-key="label" @change="onSelectCrossStore">
            <view class="filter-field">{{ crossStoreName || '选择店铺' }}</view>
          </picker>
          <view class="filter-chips">
            <view
              v-for="r in PRINTED_RANGES"
              :key="r.key"
              class="chip"
              :class="{ on: candidate.printedRange === r.key }"
              @click="setPrintedRange(r.key)"
            >{{ r.label }}</view>
          </view>
          <view class="filter-dates">
            <picker mode="date" :value="candidate.printedFrom" @change="candidate.printedFrom = $event.detail.value">
              <view class="date-field">{{ candidate.printedFrom || '开始日期' }}</view>
            </picker>
            <text class="date-sep">~</text>
            <picker mode="date" :value="candidate.printedTo" @change="candidate.printedTo = $event.detail.value">
              <view class="date-field">{{ candidate.printedTo || '结束日期' }}</view>
            </picker>
          </view>
          <view class="filter-row">
            <input v-model="candidate.keyword" class="filter-input" placeholder="货件号搜索" confirm-type="search" @confirm="loadCrossCandidates" />
            <view class="btn primary sm" :class="{ disabled: candidate.loading }" @click="loadCrossCandidates">搜索</view>
          </view>
          <view class="sheet-sub">
            <text v-if="candidate.loading">加载中…</text>
            <text v-else-if="crossStoreName">店铺「{{ crossStoreName }}」待发运货件(共 {{ candidate.postings.length }} 个),已排除当前发运中货件</text>
          </view>
        </view>

        <!-- 补记筛选栏(仅关键字 + 打单时间) -->
        <view v-else-if="candidate.tab === 'history'" class="candidate-filter">
          <view class="filter-chips">
            <view
              v-for="r in PRINTED_RANGES"
              :key="r.key"
              class="chip"
              :class="{ on: candidate.printedRange === r.key }"
              @click="setPrintedRange(r.key)"
            >{{ r.label }}</view>
          </view>
          <view class="filter-dates">
            <picker mode="date" :value="candidate.printedFrom" @change="candidate.printedFrom = $event.detail.value">
              <view class="date-field">{{ candidate.printedFrom || '开始日期' }}</view>
            </picker>
            <text class="date-sep">~</text>
            <picker mode="date" :value="candidate.printedTo" @change="candidate.printedTo = $event.detail.value">
              <view class="date-field">{{ candidate.printedTo || '结束日期' }}</view>
            </picker>
          </view>
          <view class="filter-row">
            <input v-model="candidate.keyword" class="filter-input" placeholder="货件号搜索" confirm-type="search" @confirm="loadHistoryCandidates" />
            <view class="btn primary sm" :class="{ disabled: candidate.loading }" @click="loadHistoryCandidates">搜索</view>
          </view>
          <view class="sheet-sub">
            <text v-if="candidate.loading">加载中…</text>
            <text v-else>全部店铺待发运货件(共 {{ candidate.postings.length }} 个),已排除当前发运中货件</text>
          </view>
        </view>

        <scroll-view scroll-y class="candidate-scroll">
          <view v-if="candidate.loading && !candidate.postings.length" class="empty small">加载中…</view>
          <view v-else-if="!candidate.postings.length" class="empty small">{{ candidate.tab === 'self' ? '没有可加入的「已准备发运」货件' : '没有符合筛选条件的待发运货件' }}</view>
          <view v-else>
            <view v-for="p in candidate.postings" :key="p.posting_number" class="posting-item candidate-item" @click="toggleCandidate(p.posting_number)">
              <view class="candidate-check" :class="{ on: candidate.selected[p.posting_number] }">
                {{ candidate.selected[p.posting_number] ? '✓' : '' }}
              </view>
              <view class="posting-main">
                <view class="posting-number mono">{{ p.posting_number }}</view>
                <view v-if="candidate.tab === 'cross' || candidate.tab === 'history'" class="posting-store">{{ p.store_name || p.store_id }}{{ String(p.store_id) === String(detail.storeId) ? '(本店)' : '·跨店' }}</view>
                <view v-if="(candidate.tab === 'cross' || candidate.tab === 'history') && (p.printed_at || p.waybill_printed_at)" class="posting-time">
                  打单 {{ fmtPrinted(p.printed_at || p.waybill_printed_at) }}
                </view>
                <view class="posting-products">
                  <view v-for="it in p.products || []" :key="it.sku || it.offer_id || it.name" class="posting-product">
                    <image v-if="it.image_url" class="posting-img" :src="it.image_url" mode="aspectFill" />
                    <view v-else class="posting-img placeholder-img" />
                    <text class="posting-name">{{ it.name || it.offer_id || it.sku }}</text>
                    <text class="posting-qty">×{{ it.quantity ?? '' }}</text>
                  </view>
                </view>
              </view>
            </view>
          </view>
        </scroll-view>
        <view class="sheet-actions">
          <view class="btn ghost" @click="candidate.open = false">取消</view>
          <view class="btn primary" :class="{ disabled: candidate.loading || candidate.saving }" @click="onConfirmAddCandidates">{{ candidate.saving ? '保存中…' : (detail.fromHistory ? '补记选中' : '加入选中') }}</view>
        </view>
      </view>
    </view>

    <!-- 货运标签预览弹窗 -->
    <view v-if="preview.open" class="mask" @click="preview.open = false">
      <view class="sheet preview-sheet" @click.stop>
        <view class="sheet-title">
          货运标签预览
          <text v-if="preview.images.length > 1" class="page-indicator">{{ preview.page + 1 }}/{{ preview.images.length }}</text>
        </view>
        <image v-if="preview.images.length" class="preview-img" :src="preview.images[preview.page]" mode="widthFix" />
        <view v-if="preview.images.length > 1" class="preview-nav">
          <view class="btn ghost sm" :class="{ disabled: preview.page === 0 }" @click="previewPrev">上一页</view>
          <view class="btn ghost sm" :class="{ disabled: preview.page === preview.images.length - 1 }" @click="previewNext">下一页</view>
        </view>
        <view class="form-hint">服务器按 PDF 渲染 76×130mm 竖向纸,预览即实际出纸版式。</view>
      </view>
    </view>

    <!-- 快递员联系方式配置弹窗 -->
    <view v-if="contactConfigs.open" class="mask" @click="contactConfigs.open = false">
      <view class="sheet config-sheet" @click.stop>
        <view class="sheet-title">快递员联系方式配置 <text class="sheet-sub">全店铺通用</text></view>
        <scroll-view scroll-y class="config-scroll">
          <view v-if="!contactConfigs.list.length" class="empty small">暂无联系方式配置</view>
          <view v-for="(c, i) in contactConfigs.list" :key="c.id" class="config-item">
            <view class="config-item-head">
              <text class="config-def" @click="setContactConfigDefault(i)">
                {{ c.isDefault ? '⭐ 默认' : '设为默认' }}
              </text>
              <text class="config-remove" @click="removeContactConfig(i)">删除</text>
            </view>
            <view class="form-row">
              <text class="form-label">电话 <text class="req">*</text></text>
              <input v-model="c.phone" class="form-input" placeholder="快递员联系电话" />
            </view>
            <view class="form-row">
              <text class="form-label">下单人名称</text>
              <input v-model="c.wechatNickname" class="form-input" placeholder="选填,默认店铺名" />
            </view>
            <view class="form-row">
              <text class="form-label">地址 <text class="req">*</text></text>
              <input v-model="c.comment" class="form-input" placeholder="提供给快递公司的取件地址" />
            </view>
          </view>
        </scroll-view>
        <view class="sheet-actions">
          <view class="btn ghost" @click="addContactConfig">添加联系方式</view>
          <view class="spacer"></view>
          <view class="btn ghost" @click="contactConfigs.open = false">关闭</view>
          <view class="btn primary" :class="{ disabled: contactConfigs.saving }" @click="saveContactConfigs">
            {{ contactConfigs.saving ? '保存中…' : '保存配置' }}
          </view>
        </view>
      </view>
    </view>

    <!-- 底部功能导航(参考安卓端排版) -->
    <app-tabbar active="container" />
  </view>
</template>

<script setup>
// FBS 发运管理(2026-10-31,自 web 端 CarriageManage.vue 移植)
// 流程:查看待处理/已完成清单 → 创建发运 → 查看/调整货件 → 设快递员联系方式(OGL 上门取件)
//      → 确认发运 → 打印/预览货运标签(未确认禁用)→ 取消发运。
import { ref, reactive, computed } from 'vue';
import { onShow, onPullDownRefresh } from '@dcloudio/uni-app';
import AppTabbar from '../../components/app-tabbar/app-tabbar.vue';
import {
  getCarriageList,
  getCarriageHistory,
  createCarriage,
  getCarriage,
  getCarriagePostings,
  getPendingPostings,
  approveCarriage,
  cancelCarriage,
  getCarriageCourierContact,
  setCarriageCourierContact,
  setCarriagePostings,
  getAvailableCarriagePostings,
  getMixedCarriageCandidates,
  addMixedCarriagePostings,
  removeMixedCarriagePosting,
  listCourierContactConfigs,
  saveCourierContactConfigs,
} from '../../api/order.js';
import { getContainerLabelPreview, printContainerLabel, getContainerLabelPrintStatus } from '../../api/print-agent.js';
import { getStores } from '../../api/task-center.js';

// ── 状态文案 ────────────────────────────────────────────
const CARRIAGE_STATUS_LABELS = {
  new: '新建',
  formed: '已形成',
  created: '已创建',
  awaiting_delivery: '待发运',
  delivering: '运输中',
  received: '已接收',
  delivered: '已送达',
  cancelled: '已取消',
  closed: '已完结',
  archived: '已归档',
};
function carriageStatusLabel(status) {
  return CARRIAGE_STATUS_LABELS[status] || status || '—';
}
// 货件状态(operate_status,与订单处理一致;2026-11-02 详情/创建发运弹窗展示)
const POSTING_STATUS_LABELS = {
  wait_process: { label: '待采购', cls: 'st-warn' },
  wait_stock: { label: '待入库', cls: 'st-info' },
  wait_stick: { label: '待打单', cls: 'st-info' },
  wait_dispatch: { label: '待发运', cls: 'st-info' },
  dispatching: { label: '交运中', cls: 'st-info' },
  delivering: { label: '集运中', cls: 'st-ok' },
  signed: { label: '已签收', cls: 'st-ok' },
  settled: { label: '已成功', cls: 'st-ok' },
  returned: { label: '已退货', cls: 'st-warn' },
  cancelled: { label: '已取消', cls: 'st-err' },
};
function postingStatusMeta(status) {
  return POSTING_STATUS_LABELS[status] || null;
}
// ozon_status 兜底文案(历史快照本地查不到 operate_status 时用)
const OZON_STATUS_LABELS = {
  awaiting_packaging: '待打包',
  awaiting_registration: '待登记',
  awaiting_deliver: '待发运',
  dispatching: '交运中',
  delivering: '集运中',
  delivered: '已送达',
  not_delivered: '未送达',
  arbitration: '仲裁中',
  cancelled: '已取消',
};
function ozonStatusLabel(status) {
  return OZON_STATUS_LABELS[status] || status || '—';
}
function postingStatusText(p) {
  const m = postingStatusMeta(p?.operate_status);
  if (m) return m.label;
  if (p?.operate_status) return p.operate_status;
  return ozonStatusLabel(p?.ozon_status);
}
// 列表接口不返回 available_actions,按状态判断是否已确认
// 2026-11-02 实测:formed(已形成)即可生成货位标签,仅 new(新建)不可用
const UNCONFIRMED_CARRIAGE_STATUSES = ['new'];
const PENDING_STATUSES = ['new', 'formed', 'created', 'awaiting_delivery', 'delivering'];

function canPrint(row) {
  return row && !UNCONFIRMED_CARRIAGE_STATUSES.includes(row.status);
}

// ── 数据状态 ────────────────────────────────────────────
const tab = ref('pending');
const loading = ref(false);       // 进行中清单加载中
const historyLoading = ref(false); // 已完成历史加载中(2026-11-02:与进行中分开,支持"全部"同时加载)
const loaded = ref(false);
const stores = ref([]); // 可用店铺(已配置 sync_credentials)
const activeStoreId = ref(''); // 配置/历史接口鉴权用
const pendingRows = ref([]);
const historyRows = ref([]);
const methodGroups = computed(() => {
  // 按 店铺+配送方式 分组,组内占位行在前
  const map = new Map();
  for (const row of pendingRows.value) {
    const key = row.store_id + '|' + row.delivery_method_id;
    if (!map.has(key)) {
      map.set(key, {
        methodKey: key,
        rows: [],
      });
    }
    map.get(key).rows.push(row);
  }
  const groups = [...map.values()];
  for (const g of groups) {
    g.rows.sort((a, b) => (Number(a.is_placeholder) ? -1 : 1) - (Number(b.is_placeholder) ? -1 : 1));
  }
  return groups;
});

// 店铺编号排序:YQL01→1, YQL02→2...(无法提取数字时排最后)
function storeRank(name = '') {
  const m = String(name).match(/(\d+)/);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}
// 全部:进行中(不含"待创建"占位行) + 已完成历史
// 2026-11-04:按发运时间排序(降序,最新在前),同一天按店铺名第二排序(YQL01, YQL02...),再按发运单号降序
const allRows = computed(() => {
  const rows = [
    ...pendingRows.value.filter((r) => !r.is_placeholder),
    ...historyRows.value,
  ];
  return rows.sort((a, b) => {
    const da = a.departure_date || '';
    const db = b.departure_date || '';
    if (da !== db) return da > db ? -1 : 1;
    const ra = storeRank(a.store_name || a.store_id);
    const rb = storeRank(b.store_name || b.store_id);
    if (ra !== rb) return ra - rb;
    return Number(b.id || 0) - Number(a.id || 0);
  });
});
const listRows = computed(() => (tab.value === 'pending' ? pendingRows.value : allRows.value));

// 创建发运弹窗(2026-11-02:参考详情弹窗,展示将自动进入发运的货件列表+状态)
const createModal = reactive({
  open: false,
  storeId: '',
  storeName: '',
  deliveryMethodId: '',
  deliveryMethodName: '',
  departureDate: '',
  loading: false,
  postings: [],
  creating: false,
});

// 详情弹窗
const detail = reactive({
  open: false,
  fromHistory: false,
  carriageId: 0,
  storeId: '',
  storeName: '',
  carriage: null,
  postings: [],
  manualSnapshot: [], // 2026-11-02:进入详情时的跨店货件快照(保存时 diff 本地增删)
  postingsLoading: false,
  contact: [],
  phone: '',
  wechatNickname: '',
  comment: '',
  selectedContactConfigId: '',
  containersCount: '',
  savingContact: false,
  approving: false,
  cancelling: false,
});
const editPostings = reactive({ dirty: false, saving: false });

// 货件列表弹窗(2026-11-02:点击卡片"货件数"快速查看)
// 占位行(id=0)走 getPendingPostings(该配送方式下 awaiting_deliver 货件),
// 真实发运走 getCarriagePostings。
const postingsModal = reactive({
  open: false,
  loading: false,
  storeId: '',
  storeName: '',
  title: '',
  deliveryMethodId: '',
  postings: [],
});

// 可加入货件候选(2026-11-02:本店/跨店分页 + 打单时间筛选)
// 2026-11-08:已完成发运单进入 history 模式(本地补记,本店+跨店)。
const candidate = reactive({
  open: false,
  loading: false,
  saving: false,
  tab: 'self',            // self=本店货件 / cross=跨店货件 / history=已完成发运单本地补记
  sourceStoreId: '',      // 跨店:候选店铺 id
  printedRange: 'all',    // 打单时间快捷筛选:all/today/yesterday/3d/7d
  printedFrom: '',        // 自定义开始日期 YYYY-MM-DD
  printedTo: '',          // 自定义结束日期 YYYY-MM-DD
  keyword: '',
  postings: [],
  selected: {},
});

// 货运标签预览
const preview = reactive({ open: false, images: [], page: 0 });

// 快递员联系方式配置(全店铺通用)
const contactConfigs = reactive({ open: false, loaded: false, saving: false, list: [] });

const contactApplicable = computed(() => {
  const c = detail.carriage;
  return c?.first_mile_type === 'pickup' && c?.integration_type === 'ozon_outsourced';
});
const postingsEditable = computed(() => !detail.fromHistory && detail.carriage?.status === 'new');
const defaultContactConfig = computed(
  () => contactConfigs.list.find((c) => c.isDefault) || contactConfigs.list[0] || null
);
// 详情「选择配置」picker 数据(带"手动填写"占位)
const contactConfigNames = computed(() => {
  const names = [{ id: '', label: '手动填写' }];
  for (const c of contactConfigs.list) {
    names.push({
      id: c.id,
      label: `${c.wechatNickname || c.phone || '(未命名)'}${c.phone ? ' · ' + c.phone : ''}${c.isDefault ? ' · 默认' : ''}`,
    });
  }
  return names;
});
const contactConfigIndex = computed(() => {
  const idx = contactConfigNames.value.findIndex((n) => n.id === detail.selectedContactConfigId);
  return idx >= 0 ? idx : 0;
});

// ── 跨店候选(2026-11-02) ────────────────────────────────
const PRINTED_RANGES = [
  { key: 'all', label: '全部' },
  { key: 'today', label: '今天' },
  { key: 'yesterday', label: '昨天' },
  { key: '3d', label: '近3天' },
  { key: '7d', label: '近7天' },
];
// 可选候选店铺:排除发运单归属店铺
const crossStores = computed(() =>
  stores.value.filter((s) => String(s.id) !== String(detail.storeId))
);
const crossStoreNames = computed(() =>
  crossStores.value.map((s) => ({ label: s.name || s.id, value: s.id }))
);
const crossStoreName = computed(() => {
  const s = crossStores.value.find((x) => String(x.id) === String(candidate.sourceStoreId));
  return s?.name || candidate.sourceStoreId || '';
});

function toast(title, icon = 'none') {
  uni.showToast({ title, icon, duration: 2200 });
}

function hasAction(action) {
  return Array.isArray(detail.carriage?.available_actions) && detail.carriage.available_actions.includes(action);
}

// ── 加载 ────────────────────────────────────────────────
function loadStores() {
  return getStores()
    .then((list) => {
      stores.value = (list || []).filter((s) => s?.sync_credentials?.clientId);
      activeStoreId.value = stores.value[0]?.id || '';
    })
    .catch((err) => toast(err.message || '店铺列表加载失败'));
}

// 待处理:聚合所有可用店铺发运清单
async function loadCarriages() {
  if (loading.value) return;
  loading.value = true;
  try {
    const jobs = stores.value.map(async (s) => {
      try {
        const data = await getCarriageList(s.id, { limit: 1000 });
        return { storeId: s.id, storeName: s.name || '', methods: data?.methods || [] };
      } catch (err) {
        toast(`店铺「${s.name || s.id}」发运清单加载失败:${err.message || err}`);
        return { storeId: s.id, storeName: s.name || '', methods: [] };
      }
    });
    const storeResults = await Promise.all(jobs);
    const rows = [];
    for (const sr of storeResults) {
      for (const m of sr.methods || []) {
        for (const c of m.carriages || []) {
          const isPlaceholder = !Number(c.id) || Number(c.id) <= 0;
          rows.push({
            ...c,
            printed: !!c.printed,
            is_placeholder: isPlaceholder,
            store_id: sr.storeId,
            store_name: sr.storeName || '',
            delivery_method_id: m.delivery_method_id,
            delivery_method_name: m.delivery_method_name || '',
            departure_date: m.departure_date || '',
            warehouse_name: m.warehouse_name || '',
            warehouse_city: m.warehouse_city || '',
            timeslot: (m.timeslot_from || '') + (m.timeslot_to ? ' ~ ' + m.timeslot_to : ''),
          });
        }
      }
    }
    pendingRows.value = rows;
    loaded.value = true;
    fillPrintedStatus(pendingRows.value.filter((r) => !r.is_placeholder));
  } catch (err) {
    toast(err.message || '发运清单加载失败');
  } finally {
    loading.value = false;
  }
}

// 回填货运标签打印状态(失败静默)
async function fillPrintedStatus(rows) {
  const byStore = new Map();
  for (const r of rows) {
    if (!byStore.has(r.store_id)) byStore.set(r.store_id, []);
    byStore.get(r.store_id).push(r);
  }
  await Promise.all(
    [...byStore.entries()].map(async ([storeId, list]) => {
      try {
        const ids = list.map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0);
        if (!ids.length) return;
        const data = await getContainerLabelPrintStatus(storeId, ids);
        for (const r of list) {
          if (data?.printed && data.printed[Number(r.id)]) {
            const row = pendingRows.value.find((x) => x.store_id === storeId && Number(x.id) === Number(r.id));
            if (row) row.printed = true;
          }
        }
      } catch { /* 忽略 */ }
    })
  );
}

// 已完成:本地持久化历史(全店铺)
async function loadHistory() {
  if (historyLoading.value) return;
  historyLoading.value = true;
  try {
    const data = await getCarriageHistory(activeStoreId.value);
    historyRows.value = (data?.items || []).map((it) => ({
      ...it,
      status_label:
        it.archived_at && PENDING_STATUSES.includes(it.status) ? '已归档' : carriageStatusLabel(it.status),
    }));
    loaded.value = true;
  } catch (err) {
    toast(err.message || '发运历史加载失败');
  } finally {
    historyLoading.value = false;
  }
}

function refresh() {
  if (tab.value === 'pending') {
    if (!stores.value.length) {
      loadStores().then(loadCarriages);
    } else {
      loadCarriages();
    }
  } else {
    // 全部模式:进行中 + 历史一起刷新
    const loadAll = () => {
      loadCarriages();
      loadHistory();
    };
    if (!stores.value.length) {
      loadStores().then(loadAll);
    } else {
      loadAll();
    }
  }
}

function switchTab(t) {
  if (tab.value === t) return;
  tab.value = t;
  loaded.value = false;
  refresh();
}

onShow(() => {
  if (!stores.value.length) {
    loadStores().then(() => {
      if (tab.value === 'pending') loadCarriages();
      else {
        loadCarriages();
        loadHistory();
      }
    });
  } else if (tab.value === 'pending') {
    // 回到页面时刷新待处理清单(创建/确认/取消后返回保持最新)
    loadCarriages();
  } else if (tab.value === 'all') {
    loadCarriages();
    loadHistory();
  }
});

onPullDownRefresh(() => {
  refresh().finally(() => uni.stopPullDownRefresh());
});

// ── 创建发运 ────────────────────────────────────────────
async function openCreate(row) {
  createModal.storeId = row.store_id;
  createModal.storeName = row.store_name || '';
  createModal.deliveryMethodId = String(row.delivery_method_id || '');
  createModal.deliveryMethodName = row.delivery_method_name || '';
  createModal.departureDate = new Date().toISOString().slice(0, 10);
  createModal.creating = false;
  createModal.postings = [];
  createModal.open = true;
  await loadCreatePostings();
}

// 加载该配送方式下将自动进入发运的待发运货件
async function loadCreatePostings() {
  if (!createModal.storeId || !createModal.deliveryMethodId) {
    createModal.postings = [];
    return;
  }
  createModal.loading = true;
  try {
    const data = await getPendingPostings(createModal.storeId, createModal.deliveryMethodId);
    createModal.postings = data?.postings || [];
  } catch (err) {
    toast(err.message || '待发运货件加载失败');
    createModal.postings = [];
  } finally {
    createModal.loading = false;
  }
}

async function createSubmit() {
  if (!createModal.storeId || !createModal.deliveryMethodId) {
    toast('缺少店铺或配送方式信息');
    return;
  }
  createModal.creating = true;
  try {
    const body = { deliveryMethodId: Number(createModal.deliveryMethodId) };
    if (createModal.departureDate) body.departureDate = createModal.departureDate;
    const r = await createCarriage(createModal.storeId, body);
    toast(`发运创建成功:${r?.carriage_id ? '#' + r.carriage_id : ''}`, 'success');
    createModal.open = false;
    await loadCarriages();
    const cid = Number(r?.carriage_id);
    if (cid > 0) {
      const found = pendingRows.value.find(
        (row) => Number(row.id) === cid && row.store_id === createModal.storeId
      );
      openDetail(found || {
        id: cid,
        store_id: createModal.storeId,
        store_name: createModal.storeName,
        status: 'new',
        delivery_method_id: createModal.deliveryMethodId,
        delivery_method_name: createModal.deliveryMethodName,
      });
    }
  } catch (err) {
    toast(err.message || '创建发运失败');
  } finally {
    createModal.creating = false;
  }
}

// ── 详情 ──────────────────────────────────────────────────
async function openDetail(row) {
  detail.open = true;
  detail.carriageId = Number(row.id);
  detail.storeId = row.store_id || activeStoreId.value;
  detail.storeName = row.store_name || '';
  detail.fromHistory = !!row.from_history;
  detail.carriage = { ...row };
  detail.postings = [];
  detail.contact = [];
  detail.phone = '';
  detail.wechatNickname = '';
  detail.comment = '';
  detail.containersCount = '';
  detail.selectedContactConfigId = '';
  editPostings.dirty = false;
  if (!contactConfigs.loaded) await loadContactConfigs();

  if (row.from_history) {
    // 历史快照:直接展示本地保存的货件/联系方式
    detail.carriage = { ...row, ...(row.carriage || {}), available_actions: [] };
    detail.postings = row.postings || [];
    detail.contact = row.contact || [];
    const first = detail.contact[0];
    detail.phone = first?.phone || '';
    detail.wechatNickname = first?.wechat_nickname || detail.storeName;
    detail.comment = first?.comment || '';
    return;
  }
  await Promise.all([loadCarriageDetail(), loadPostings(), loadContact()]);
}

function closeDetail() {
  if (editPostings.dirty) {
    uni.showModal({
      title: '货件有未保存修改',
      content: '直接关闭将丢失对货件列表的修改,是否确认关闭?',
      success: (res) => {
        if (res.confirm) detail.open = false;
      },
    });
    return;
  }
  detail.open = false;
}

async function loadCarriageDetail() {
  try {
    const data = await getCarriage(detail.storeId, detail.carriageId);
    detail.carriage = { ...detail.carriage, ...(data || {}) };
  } catch (err) {
    toast(`获取发运详情失败:${err.message || err}`);
  }
}

async function loadPostings() {
  detail.postingsLoading = true;
  try {
    const data = await getCarriagePostings(detail.storeId, detail.carriageId, { limit: 100 });
    detail.postings = data?.postings || [];
    // 2026-11-02:记录进入详情时的跨店货件快照(保存时 diff 本地增删)
    detail.manualSnapshot = detail.postings
      .filter((p) => p.source === 'manual')
      .map((p) => `${p.store_id}|${p.posting_number}`);
  } catch (err) {
    toast(`获取发运货件失败:${err.message || err}`);
  } finally {
    detail.postingsLoading = false;
  }
}

// ── 货件列表弹窗(2026-11-02:点击卡片"货件数"快速查看) ─────
async function onViewPostings(row) {
  postingsModal.open = true;
  postingsModal.loading = true;
  postingsModal.storeId = row.store_id || activeStoreId.value;
  postingsModal.storeName = row.store_name || '';
  postingsModal.deliveryMethodId = row.delivery_method_id || '';
  postingsModal.postings = [];
  if (row.from_history) {
    // 已完成发运:直接展示本地历史快照
    postingsModal.title = `发运 #${row.id} · 货件列表(历史快照)`;
    postingsModal.postings = row.postings || [];
    postingsModal.loading = false;
    return;
  }
  postingsModal.title = row.is_placeholder
    ? `${row.delivery_method_name || row.delivery_method_id} · 待发运货件`
    : `发运 #${row.id} · 货件列表`;
  try {
    if (row.is_placeholder) {
      const data = await getPendingPostings(postingsModal.storeId, row.delivery_method_id);
      postingsModal.postings = data?.postings || [];
    } else {
      // 真实发运:Ozon 单页上限 100,按 cursor 翻页取全
      const all = [];
      let cursor = '';
      let guard = 0;
      do {
        const data = await getCarriagePostings(postingsModal.storeId, Number(row.id), { cursor, limit: 100 });
        all.push(...(data?.postings || []));
        cursor = data?.cursor || '';
        guard += 1;
        if (guard > 20) break; // 最多 2000 条,防死循环
      } while (cursor && all.length < 1000);
      postingsModal.postings = all;
    }
  } catch (err) {
    toast(`获取货件列表失败:${err.message || err}`);
  } finally {
    postingsModal.loading = false;
  }
}

function closePostingsModal() {
  postingsModal.open = false;
}

// 货件期限展示(2026-11-02):已妥投(交运/签收/取消/退货)不显示期限徽标
const SHIPPED_STATUSES = ['delivering', 'delivered', 'cancelled', 'returned'];
function postingDeadlineVisible(p) {
  return !!p?.shipment_date && !SHIPPED_STATUSES.includes(p?.ozon_status);
}
function fmtDeadline(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function isDeadlineUrgent(iso) {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  if (isNaN(t)) return false;
  const now = Date.now();
  return t > now && t <= now + 24 * 3600 * 1000;
}
function isDeadlineOverdue(iso) {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  return !isNaN(t) && t <= Date.now();
}

// ── 快递员联系方式配置 ────────────────────────────────────
async function loadContactConfigs(force = false) {
  if (contactConfigs.loaded && !force) return;
  try {
    const data = await listCourierContactConfigs(activeStoreId.value);
    contactConfigs.list = data?.contacts || [];
    contactConfigs.loaded = true;
  } catch (err) {
    toast(err.message || '联系方式配置加载失败');
  }
}

function openContactConfig() {
  if (!contactConfigs.loaded) loadContactConfigs();
  contactConfigs.open = true;
}
function addContactConfig() {
  contactConfigs.list.push({
    id: String(Date.now()) + Math.random().toString(36).slice(2, 6),
    phone: '',
    wechatNickname: '',
    comment: '',
    isDefault: false,
  });
}
function removeContactConfig(index) {
  contactConfigs.list.splice(index, 1);
}
function setContactConfigDefault(index) {
  for (const c of contactConfigs.list) c.isDefault = false;
  contactConfigs.list[index].isDefault = true;
}
async function saveContactConfigs() {
  const incomplete = contactConfigs.list.find((c) => !(c.phone || '').trim() || !(c.comment || '').trim());
  if (incomplete) {
    toast('每条配置都需要填写电话和地址');
    return;
  }
  const valid = contactConfigs.list.filter((c) => (c.phone || '').trim() && (c.comment || '').trim());
  contactConfigs.saving = true;
  try {
    const data = await saveCourierContactConfigs(activeStoreId.value, valid);
    contactConfigs.list = data?.contacts || [];
    contactConfigs.loaded = true;
    toast('联系方式配置已保存', 'success');
  } catch (err) {
    toast(err.message || '保存联系方式配置失败');
  } finally {
    contactConfigs.saving = false;
  }
}

// 详情表单:选择已配置的联系方式后自动填充
function onSelectContactConfig(idx) {
  const item = contactConfigNames.value[idx];
  if (!item || !item.id) {
    detail.selectedContactConfigId = '';
    return;
  }
  const cfg = contactConfigs.list.find((c) => c.id === item.id);
  if (!cfg) return;
  detail.selectedContactConfigId = cfg.id;
  detail.phone = cfg.phone || '';
  detail.wechatNickname = cfg.wechatNickname || detail.storeName;
  detail.comment = cfg.comment || '';
}

async function loadContact() {
  if (!contactConfigs.loaded) await loadContactConfigs();
  const defaultItem = defaultContactConfig.value;
  const storeName = detail.storeName;
  try {
    const data = await getCarriageCourierContact(detail.storeId, detail.carriageId);
    const list = data?.contact || [];
    detail.contact = list;
    const first = list[0];
    // Ozon 已存值优先 → 配置默认项兜底 → 微信昵称再兜底店铺名
    detail.phone = first?.phone || defaultItem?.phone || '';
    detail.wechatNickname = first?.wechat_nickname || defaultItem?.wechatNickname || storeName;
    detail.comment = first?.comment || defaultItem?.comment || '';
    detail.selectedContactConfigId = '';
  } catch {
    // 不适用/未配置时静默:详情页仍可手动填写
    detail.contact = [];
    detail.phone = defaultItem?.phone || '';
    detail.wechatNickname = defaultItem?.wechatNickname || storeName;
    detail.comment = defaultItem?.comment || '';
    detail.selectedContactConfigId = '';
  }
}

async function onSaveContact() {
  if (!(detail.phone || '').trim()) {
    toast('请填写快递员联系电话');
    return;
  }
  if (!(detail.comment || '').trim()) {
    toast('请填写提供给快递公司的取件地址');
    return;
  }
  detail.savingContact = true;
  try {
    await setCarriageCourierContact(detail.storeId, detail.carriageId, {
      phone: detail.phone.trim(),
      wechatNickname: detail.wechatNickname.trim(),
      comment: detail.comment.trim(),
    });
    toast('快递员联系方式已保存', 'success');
    await loadContact();
  } catch (err) {
    toast(err.message || '保存联系方式失败');
  } finally {
    detail.savingContact = false;
  }
}

async function onSetAsDefault() {
  if (!(detail.phone || '').trim()) {
    toast('请先填写快递员联系电话');
    return;
  }
  if (!(detail.comment || '').trim()) {
    toast('请填写提供给快递公司的取件地址');
    return;
  }
  try {
    const list = contactConfigs.list.map((c) => ({ ...c, isDefault: false }));
    const idx = list.findIndex((c) => c.phone === detail.phone.trim());
    if (idx >= 0) {
      list[idx] = {
        ...list[idx],
        phone: detail.phone.trim(),
        wechatNickname: detail.wechatNickname.trim(),
        comment: detail.comment.trim(),
        isDefault: true,
      };
    } else {
      list.push({
        id: String(Date.now()) + Math.random().toString(36).slice(2, 6),
        phone: detail.phone.trim(),
        wechatNickname: detail.wechatNickname.trim(),
        comment: detail.comment.trim(),
        isDefault: true,
      });
    }
    const data = await saveCourierContactConfigs(activeStoreId.value, list);
    contactConfigs.list = data?.contacts || [];
    toast('当前联系方式已设为默认配置', 'success');
  } catch (err) {
    toast(err.message || '设为默认失败');
  }
}

// ── 货件增加/删除(set-postings 全量覆盖) ────────────────
async function onOpenCandidate() {
  candidate.open = true;
  candidate.selected = {};
  candidate.printedRange = 'all';
  candidate.printedFrom = '';
  candidate.printedTo = '';
  candidate.keyword = '';
  candidate.postings = [];
  if (detail.fromHistory) {
    // 已完成发运单:本地补记模式(本店+跨店全部待发运订单)
    candidate.tab = 'history';
    await loadHistoryCandidates();
  } else {
    candidate.tab = 'self';
    candidate.sourceStoreId = '';
    await loadSelfCandidates();
  }
}

// 本店货件候选(Ozon available-postings)
async function loadSelfCandidates() {
  candidate.loading = true;
  try {
    const data = await getAvailableCarriagePostings(detail.storeId, detail.carriageId, {
      deliveryMethodId: detail.carriage?.delivery_method_id || undefined,
    });
    candidate.postings = data?.postings || [];
    if (!candidate.postings.length) toast('没有可加入的「已准备发运」货件');
  } catch (err) {
    toast(err.message || '获取可加入货件失败');
  } finally {
    candidate.loading = false;
  }
}

// 切换 本店/跨店 分页
function switchCandidateTab(tab) {
  if (candidate.tab === tab) return;
  candidate.tab = tab;
  candidate.selected = {};
  candidate.postings = [];
  if (tab === 'cross') {
    // 默认选中第一个其它店铺
    candidate.sourceStoreId = crossStores.value[0]?.id || '';
    candidate.printedRange = 'all';
    candidate.printedFrom = '';
    candidate.printedTo = '';
    candidate.keyword = '';
  }
}

function onSelectCrossStore(e) {
  const item = crossStoreNames.value[e.detail.value];
  if (item) candidate.sourceStoreId = item.value;
}

function setPrintedRange(key) {
  candidate.printedRange = key;
}

// 计算打单时间筛选区间 → UTC ISO(北京时间日界,与打单记录页一致)
function computePrintedRange(key, fromDate, toDate) {
  const pad = (n) => String(n).padStart(2, '0');
  const dayStartIso = (d) => {
    const local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T00:00:00+08:00`;
    return new Date(local).toISOString();
  };
  if (fromDate || toDate) {
    return {
      from: fromDate ? new Date(`${fromDate}T00:00:00+08:00`).toISOString() : undefined,
      to: toDate ? new Date(`${toDate}T23:59:59.999+08:00`).toISOString() : undefined,
    };
  }
  const now = new Date();
  if (key === 'today') return { from: dayStartIso(now) };
  if (key === 'yesterday') {
    const y = new Date(now.getTime() - 24 * 3600 * 1000);
    return { from: dayStartIso(y), to: dayStartIso(now) };
  }
  if (key === '3d') return { from: new Date(now.getTime() - 3 * 24 * 3600 * 1000).toISOString() };
  if (key === '7d') return { from: new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString() };
  return {};
}

function fmtPrinted(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 跨店待发运候选(本地库 + 打单时间筛选)
async function loadCrossCandidates() {
  if (!candidate.sourceStoreId) {
    toast('请先选择店铺');
    return;
  }
  candidate.loading = true;
  try {
    const params = { carriageId: detail.carriageId, sourceStoreId: candidate.sourceStoreId };
    const range = computePrintedRange(candidate.printedRange, candidate.printedFrom, candidate.printedTo);
    if (range.from) params.printedFrom = range.from;
    if (range.to) params.printedTo = range.to;
    if (candidate.keyword.trim()) params.keyword = candidate.keyword.trim();
    const data = await getMixedCarriageCandidates(detail.storeId, params);
    candidate.postings = data?.postings || [];
    candidate.selected = {};
    if (!candidate.postings.length) toast('没有符合筛选条件的待发运货件');
  } catch (err) {
    toast(err.message || '获取跨店待发运货件失败');
  } finally {
    candidate.loading = false;
  }
}

// 已完成发运单本地补记候选(2026-11-08):本店+跨店全部店铺,走 mixed-candidates includeSelf
async function loadHistoryCandidates() {
  candidate.loading = true;
  try {
    const allStoreIds = stores.value
      .filter((s) => s?.sync_credentials?.clientId || String(s.id) === String(detail.storeId))
      .map((s) => String(s.id));
    const params = {
      carriageId: detail.carriageId,
      sourceStoreIds: allStoreIds,
      includeSelf: true,
    };
    const range = computePrintedRange(candidate.printedRange, candidate.printedFrom, candidate.printedTo);
    if (range.from) params.printedFrom = range.from;
    if (range.to) params.printedTo = range.to;
    if (candidate.keyword.trim()) params.keyword = candidate.keyword.trim();
    const data = await getMixedCarriageCandidates(detail.storeId, params);
    candidate.postings = data?.postings || [];
    candidate.selected = {};
    if (!candidate.postings.length) toast('没有符合筛选条件的待发运货件');
  } catch (err) {
    toast(err.message || '获取补记候选失败');
  } finally {
    candidate.loading = false;
  }
}

function toggleCandidate(postingNumber) {
  candidate.selected[postingNumber] = !candidate.selected[postingNumber];
}

async function onConfirmAddCandidates() {
  const selected = candidate.postings.filter((p) => candidate.selected[p.posting_number]);
  if (!selected.length) {
    toast('请先勾选要加入的货件');
    return;
  }
  // 已完成发运单:本地补记关联(纯本地写入,不推送 Ozon)
  if (detail.fromHistory) {
    candidate.saving = true;
    try {
      const items = selected.map((p) => ({ storeId: p.store_id, postingNumber: p.posting_number }));
      const r = await addMixedCarriagePostings(detail.storeId, detail.carriageId, items);
      const addedCount = r?.addedCount ?? 0;
      candidate.open = false;
      if (addedCount) toast(`已补记 ${addedCount} 个货件`, 'success');
      else toast('所选货件均已关联,无需重复添加');
      await refreshHistoryDetail();
    } catch (err) {
      toast(err.message || '补记失败');
    } finally {
      candidate.saving = false;
    }
    return;
  }
  const existing = new Set(detail.postings.map((p) => p.posting_number));
  const added = selected.filter((p) => !existing.has(p.posting_number));
  if (!added.length) {
    toast('所选货件已在列表中');
    candidate.open = false;
    return;
  }
  detail.postings = [...detail.postings, ...added];
  editPostings.dirty = true;
  candidate.open = false;
  toast(`已加入 ${added.length} 个货件`, 'success');
}

// 已完成发运单补记后刷新历史列表并重开详情(展示本地新增 manual 行)
async function refreshHistoryDetail() {
  await loadHistory();
  const row = historyRows.value.find((r) => Number(r.id) === Number(detail.carriageId));
  if (row) await openDetail(row);
}

// 移除已完成发运单的本地补记关联(2026-11-08)
function onRemoveHistoryPosting(p) {
  uni.showModal({
    title: '移除补记关联',
    content: `确认移除货件 ${p.posting_number} 的补记关联?`,
    success: async (res) => {
      if (!res.confirm) return;
      try {
        await removeMixedCarriagePosting(detail.storeId, detail.carriageId, p.store_id, p.posting_number);
        toast('已移除补记关联', 'success');
        await refreshHistoryDetail();
      } catch (err) {
        toast(err.message || '移除失败');
      }
    },
  });
}

function onRemovePosting(p) {
  detail.postings = detail.postings.filter((x) => x.posting_number !== p.posting_number);
  editPostings.dirty = true;
}

// 保存货件(2026-11-02):本店货件走 Ozon set-postings,跨店货件本地 diff 增删
async function onSavePostings() {
  const ozonNumbers = detail.postings.filter((p) => p.source !== 'manual').map((p) => p.posting_number);
  const manualCurrent = detail.postings.filter((p) => p.source === 'manual');
  if (!ozonNumbers.length && !manualCurrent.length) {
    toast('发运至少保留 1 个货件,如需清空请取消发运');
    return false;
  }
  // 2026-12-20:确认发运后 Ozon 不再允许 set-postings(400 INCORRECT_CARRIAGE_STATUS),仅 new 状态可保存
  if (!postingsEditable.value) {
    toast('该发运单已确认,Ozon 不允许再调整货件组成,请刷新查看最新货件列表');
    return false;
  }
  editPostings.saving = true;
  try {
    // 1) 本店货件 → Ozon 全量覆盖(有本店货件才调)
    if (ozonNumbers.length) {
      await setCarriagePostings(detail.storeId, detail.carriageId, ozonNumbers);
    }
    // 2) 跨店货件 → 对比进入详情时的快照,本地增删
    const snapshot = new Set(detail.manualSnapshot || []);
    const key = (p) => `${p.store_id}|${p.posting_number}`;
    const added = manualCurrent.filter((p) => !snapshot.has(key(p)));
    const removed = [...snapshot].filter((k) => !manualCurrent.some((p) => key(p) === k));
    if (added.length) {
      await addMixedCarriagePostings(
        detail.storeId,
        detail.carriageId,
        added.map((p) => ({ storeId: p.store_id, postingNumber: p.posting_number }))
      );
    }
    for (const k of removed) {
      const sep = k.indexOf('|');
      const postingStoreId = k.slice(0, sep);
      const postingNumber = k.slice(sep + 1);
      await removeMixedCarriagePosting(detail.storeId, detail.carriageId, postingStoreId, postingNumber);
    }
    toast('货件列表已保存', 'success');
    editPostings.dirty = false;
    await loadPostings();
    await loadCarriages();
    return true;
  } catch (err) {
    const msg = err.message || '保存货件失败';
    // 状态可能已被其他端确认:把 OPI 原始错误翻译成可操作提示
    toast(/INCORRECT_CARRIAGE_STATUS/.test(msg)
      ? '该发运单已确认,Ozon 不允许再调整货件组成,请刷新后查看最新货件列表'
      : msg);
    return false;
  } finally {
    editPostings.saving = false;
  }
}

// ── 确认/取消发运 ────────────────────────────────────────
async function onApprove() {
  // 2026-11-02:OGL 上门取件发运确认前必须先保存快递员联系方式(Ozon COURIER_CONTACT_REQUIRE)
  if (contactApplicable.value && !(detail.contact || []).length) {
    toast('该发运需先保存快递员联系方式(联系电话+取件地址),再确认发运');
    return;
  }
  // 2026-12-20:Ozon 仅在 new 状态允许 set-postings;确认后未保存的货件改动将无法再提交。
  // 有改动时先自动保存货件,保存失败则中止确认。
  const hasDirtyPostings = editPostings.dirty;
  const confirmed = await new Promise((resolve) => {
    uni.showModal({
      title: '确认发运',
      content: `确认发运 #${detail.carriageId}?\n确认后发运进入「已生成」状态,后续可打印面单/货位标签。`
        + (hasDirtyPostings ? '\n\n当前有未保存的货件改动,将先保存货件再确认发运。' : ''),
      confirmText: '确认发运',
      success: (res) => resolve(res.confirm),
      fail: () => resolve(false),
    });
  });
  if (!confirmed) return;
  if (hasDirtyPostings) {
    const saved = await onSavePostings();
    if (!saved) {
      toast('货件保存失败,已取消确认发运');
      return;
    }
  }
  detail.approving = true;
  try {
    await approveCarriage(detail.storeId, detail.carriageId, detail.containersCount || undefined);
    toast(`发运 #${detail.carriageId} 已确认`, 'success');
    editPostings.dirty = false;
    await loadCarriageDetail();
    await loadPostings();
    await loadCarriages();
  } catch (err) {
    toast(err.message || '确认发运失败');
  } finally {
    detail.approving = false;
  }
}

async function onCancel() {
  const confirmed = await new Promise((resolve) => {
    uni.showModal({
      title: '取消发运',
      content: `确认取消发运 #${detail.carriageId}?\n取消后货件将回到未发运状态,可重新组入下一次发运。`,
      confirmText: '取消发运',
      confirmColor: '#ff4d4f',
      success: (res) => resolve(res.confirm),
      fail: () => resolve(false),
    });
  });
  if (!confirmed) return;
  detail.cancelling = true;
  try {
    await cancelCarriage(detail.storeId, detail.carriageId);
    toast(`发运 #${detail.carriageId} 已取消`, 'success');
    detail.open = false;
    await loadCarriages();
  } catch (err) {
    toast(err.message || '取消发运失败');
  } finally {
    detail.cancelling = false;
  }
}

// ── 货运标签预览/打印(服务器组件,未确认发运禁用) ──────
async function onPreview(row) {
  if (!canPrint(row)) {
    toast('发运确认后生成标签,方可预览');
    return;
  }
  uni.showLoading({ title: '预览加载中…' });
  try {
    const data = await getContainerLabelPreview(row.store_id, Number(row.id));
    const images = data?.images || [];
    if (!images.length) throw new Error('预览图拉取失败');
    preview.images = images;
    preview.page = 0;
    preview.open = true;
  } catch (err) {
    toast(err.message || '预览失败');
  } finally {
    uni.hideLoading();
  }
}
function previewPrev() {
  if (preview.page > 0) preview.page--;
}
function previewNext() {
  if (preview.page < preview.images.length - 1) preview.page++;
}

async function onPrint(row) {
  if (!canPrint(row)) {
    toast('发运确认后生成标签,方可打印');
    return;
  }
  const confirmed = await new Promise((resolve) => {
    uni.showModal({
      title: '打印货运标签',
      content: `打印货运标签 #${row.id}(${row.store_name})?将打印 1 张。`,
      confirmText: '打印',
      success: (res) => resolve(res.confirm),
      fail: () => resolve(false),
    });
  });
  if (!confirmed) return;
  uni.showLoading({ title: '打印中…' });
  try {
    await printContainerLabel(row.store_id, Number(row.id), '', 1);
    const r = pendingRows.value.find((x) => x.store_id === row.store_id && Number(x.id) === Number(row.id));
    if (r) r.printed = true;
    toast(`已发送打印:货运标签 #${row.id}`, 'success');
  } catch (err) {
    toast(err.message || '打印失败');
  } finally {
    uni.hideLoading();
  }
}
</script>

<style scoped>
.page {
  min-height: 100vh;
  padding: 20rpx 24rpx 220rpx; /* 预留底部导航高度 */
  box-sizing: border-box;
  background: #f5f6f7;
}

/* ── Tab ── */
.tabs {
  display: flex;
  background: #fff;
  border-radius: 16rpx;
  padding: 8rpx;
  margin-bottom: 20rpx;
}
.tab {
  flex: 1;
  text-align: center;
  padding: 16rpx 0;
  font-size: 28rpx;
  color: #86909c;
  border-radius: 12rpx;
}
.tab.on {
  background: #165dff;
  color: #fff;
  font-weight: 600;
}

/* ── 工具栏 ── */
.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 20rpx;
}
.toolbar-title {
  font-size: 26rpx;
  color: #4e5969;
  font-weight: 600;
}
.toolbar-actions {
  display: flex;
  gap: 16rpx;
}
.tool-btn {
  font-size: 26rpx;
  color: #165dff;
  padding: 8rpx 20rpx;
  background: #fff;
  border-radius: 12rpx;
}
.tool-btn.primary {
  background: #165dff;
  color: #fff;
}

/* ── 空态 ── */
.empty {
  padding: 80rpx 0;
  text-align: center;
  color: #86909c;
  font-size: 26rpx;
}
.empty.small {
  padding: 40rpx 0;
}
.empty.small {
  font-size: 24rpx;
}

/* ── 发运卡 ── */
.carriage-card {
  background: #fff;
  border-radius: 16rpx;
  padding: 24rpx;
  margin-bottom: 20rpx;
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12rpx;
}
.store-name {
  font-size: 28rpx;
  font-weight: 600;
  color: #1d2129;
}
.status-tag {
  font-size: 22rpx;
  padding: 4rpx 14rpx;
  border-radius: 8rpx;
  background: #e8f3ff;
  color: #165dff;
}
.status-tag.create-tag {
  background: #fff7e6;
  color: #d46b08;
}
.card-body {
  margin-bottom: 16rpx;
}
.label-id {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-weight: 700;
  font-size: 30rpx;
  margin-bottom: 6rpx;
}
.dm-name {
  font-size: 26rpx;
  color: #4e5969;
}
.row-sub {
  font-size: 22rpx;
  color: #86909c;
  margin-top: 4rpx;
}
.tracking-no {
  font-size: 22rpx;
  color: #0e9f6e;
  font-weight: 500;
  margin-top: 4rpx;
  letter-spacing: 0.5rpx;
}
.card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.count {
  font-size: 24rpx;
  color: #86909c;
}
.printed-mark {
  color: #00b42a;
  margin-left: 8rpx;
}
/* 2026-11-02:24h内发运期限 / 已超时 货件数徽标 */
.dl-badge {
  display: inline-block;
  margin-left: 10rpx;
  padding: 0 10rpx;
  border-radius: 8rpx;
  background: #fff7e6;
  color: #d46b08;
  font-size: 20rpx;
  line-height: 1.7;
}
.dl-badge.overdue {
  background: #ffece8;
  color: #f53f3f;
}
/* 2026-11-02:货件数可点击查看货件列表弹窗 */
.count-link {
  cursor: pointer;
}
.count-link:active {
  color: #165dff;
}
.ops {
  display: flex;
  gap: 12rpx;
}

/* ── 按钮 ── */
.btn {
  font-size: 24rpx;
  padding: 10rpx 24rpx;
  border-radius: 10rpx;
  text-align: center;
  line-height: 1.4;
}
.btn.primary {
  background: #165dff;
  color: #fff;
}
.btn.ghost {
  background: #f2f3f5;
  color: #4e5969;
}
.btn.danger {
  background: #ff4d4f;
  color: #fff;
}
.btn.sm {
  padding: 8rpx 18rpx;
  font-size: 22rpx;
}
.btn.disabled {
  opacity: 0.4;
}

/* ── 弹窗 ── */
.mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  z-index: 1000;
  display: flex;
  align-items: flex-end;
}
.sheet {
  width: 100%;
  background: #fff;
  border-radius: 24rpx 24rpx 0 0;
  padding: 32rpx 28rpx 40rpx;
  box-sizing: border-box;
  max-height: 88vh;
  display: flex;
  flex-direction: column;
}
.sheet-title {
  font-size: 32rpx;
  font-weight: 600;
  color: #1d2129;
  margin-bottom: 24rpx;
  display: flex;
  align-items: baseline;
}
.sheet-sub {
  font-size: 22rpx;
  color: #86909c;
  margin-bottom: 16rpx;
}
.page-indicator {
  font-size: 22rpx;
  color: #86909c;
  font-weight: 400;
  margin-left: 12rpx;
}
.sheet-actions {
  display: flex;
  justify-content: flex-end;
  gap: 16rpx;
  margin-top: 24rpx;
}

/* ── 表单 ── */
.form-row {
  display: flex;
  align-items: center;
  margin-bottom: 20rpx;
}
.form-label {
  width: 180rpx;
  font-size: 26rpx;
  color: #4e5969;
  flex-shrink: 0;
}
.form-value {
  font-size: 26rpx;
  color: #1d2129;
}
.form-input {
  flex: 1;
  font-size: 26rpx;
  border: 1rpx solid #e5e6eb;
  border-radius: 10rpx;
  padding: 12rpx 16rpx;
  background: #fff;
  color: #1d2129;
}
.picker-value {
  font-size: 26rpx;
  color: #165dff;
  padding: 10rpx 0;
}
.req {
  color: #ff4d4f;
}
.form-hint {
  font-size: 22rpx;
  color: #86909c;
  margin-top: 8rpx;
}

/* ── 详情 ── */
.detail-sheet {
  max-height: 92vh;
}
.detail-scroll {
  max-height: 72vh;
}
.detail-grid {
  display: flex;
  flex-wrap: wrap;
  background: #f7f8fa;
  border-radius: 12rpx;
  padding: 20rpx;
  margin-bottom: 24rpx;
}
.detail-item {
  width: 50%;
  display: flex;
  flex-direction: column;
  padding: 8rpx 0;
  box-sizing: border-box;
}
.detail-label {
  font-size: 22rpx;
  color: #86909c;
  margin-bottom: 4rpx;
}
.detail-value {
  font-size: 26rpx;
  color: #1d2129;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.detail-section {
  margin-bottom: 32rpx;
}
.section-head {
  display: flex;
  align-items: center;
  margin-bottom: 16rpx;
}
.section-name {
  font-size: 28rpx;
  font-weight: 600;
  color: #1d2129;
}
.section-hint {
  font-size: 22rpx;
  color: #86909c;
  margin-left: 12rpx;
}
.spacer {
  flex: 1;
}
.section-actions {
  display: flex;
  gap: 16rpx;
  margin-top: 8rpx;
}

/* ── 货件列表 ── */
.posting-item {
  display: flex;
  align-items: flex-start;
  padding: 16rpx 0;
  border-bottom: 1rpx solid #f2f3f5;
}
.posting-item:last-child {
  border-bottom: none;
}
.posting-main {
  flex: 1;
  min-width: 0;
}
.posting-number {
  font-size: 24rpx;
  font-weight: 600;
  color: #1d2129;
  margin-bottom: 8rpx;
}
.posting-products {
  display: flex;
  flex-direction: column;
  gap: 8rpx;
}
.posting-product {
  display: flex;
  align-items: center;
  gap: 12rpx;
}
.posting-img {
  width: 64rpx;
  height: 64rpx;
  border-radius: 8rpx;
  background: #f2f3f5;
  flex-shrink: 0;
}
.placeholder-img {
  border: 1rpx dashed #e5e6eb;
}
.posting-name {
  flex: 1;
  min-width: 0;
  font-size: 22rpx;
  color: #4e5969;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.posting-qty {
  font-size: 22rpx;
  color: #86909c;
  flex-shrink: 0;
}
.posting-ops {
  display: flex;
  align-items: center;
  gap: 16rpx;
  margin-left: 16rpx;
  flex-shrink: 0;
}
.printed-tag {
  font-size: 20rpx;
  padding: 4rpx 12rpx;
  border-radius: 8rpx;
}
.printed-tag.yes {
  background: #e8ffea;
  color: #00b42a;
}
.printed-tag.no {
  background: #f2f3f5;
  color: #86909c;
}
.remove {
  font-size: 22rpx;
  color: #ff4d4f;
}

/* ── 候选货件 ── */
.candidate-sheet {
  max-height: 88vh;
}
.candidate-scroll {
  max-height: 60vh;
}
.candidate-item {
  align-items: center;
}
.candidate-check {
  width: 40rpx;
  height: 40rpx;
  border-radius: 8rpx;
  border: 2rpx solid #c9cdd4;
  margin-right: 16rpx;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  font-size: 24rpx;
}
.candidate-check.on {
  background: #165dff;
  border-color: #165dff;
}
/* 候选分页 + 跨店筛选(2026-11-02) */
.candidate-tabs {
  display: flex;
  background: #f2f3f5;
  border-radius: 12rpx;
  padding: 4rpx;
  margin-bottom: 16rpx;
}
.candidate-tab {
  flex: 1;
  text-align: center;
  font-size: 26rpx;
  color: #4e5969;
  padding: 12rpx 0;
  border-radius: 10rpx;
}
.candidate-tab.on {
  background: #fff;
  color: #165dff;
  font-weight: 600;
}
.candidate-filter {
  display: flex;
  flex-direction: column;
  gap: 12rpx;
  margin-bottom: 16rpx;
}
.filter-field {
  font-size: 24rpx;
  color: #1d2129;
  background: #f7f8fa;
  border: 1rpx solid #e5e6eb;
  border-radius: 8rpx;
  padding: 12rpx 16rpx;
}
.filter-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 12rpx;
}
.chip {
  font-size: 22rpx;
  color: #4e5969;
  background: #f7f8fa;
  border: 1rpx solid #e5e6eb;
  border-radius: 24rpx;
  padding: 6rpx 20rpx;
}
.chip.on {
  color: #165dff;
  border-color: #165dff;
  background: #eaf1ff;
}
.filter-dates {
  display: flex;
  align-items: center;
  gap: 12rpx;
}
.date-field {
  flex: 1;
  font-size: 22rpx;
  color: #1d2129;
  background: #f7f8fa;
  border: 1rpx solid #e5e6eb;
  border-radius: 8rpx;
  padding: 10rpx 12rpx;
  text-align: center;
}
.date-sep {
  color: #86909c;
}
.filter-row {
  display: flex;
  gap: 12rpx;
}
.filter-input {
  flex: 1;
  font-size: 24rpx;
  background: #f7f8fa;
  border: 1rpx solid #e5e6eb;
  border-radius: 8rpx;
  padding: 10rpx 16rpx;
}
.posting-store {
  font-size: 20rpx;
  color: #c41d7f;
  margin-bottom: 6rpx;
}
.posting-time {
  font-size: 20rpx;
  color: #86909c;
  margin-bottom: 8rpx;
}
.posting-tags {
  display: flex;
  gap: 8rpx;
  margin-bottom: 8rpx;
}
.self-tag {
  font-size: 20rpx;
  color: #165dff;
  background: #eaf1ff;
  border-radius: 6rpx;
  padding: 2rpx 10rpx;
}
.cross-tag {
  font-size: 20rpx;
  color: #c41d7f;
  background: #fdeaf3;
  border-radius: 6rpx;
  padding: 2rpx 10rpx;
}

/* ── 货件状态标签(2026-11-02,详情/创建发运弹窗) ── */
.posting-status {
  font-size: 20rpx;
  border-radius: 6rpx;
  padding: 2rpx 10rpx;
}
.posting-status.st-info { color: #165dff; background: #eaf1ff; }
.posting-status.st-ok { color: #16a34a; background: #dcfce7; }
.posting-status.st-warn { color: #f59e0b; background: #fef3c7; }
.posting-status.st-err { color: #ef4444; background: #fee2e2; }
.posting-status.st-muted { color: #86909c; background: #f2f3f5; }

/* ── 创建发运弹窗:待发运货件列表(2026-11-02) ── */
.create-postings-section {
  margin-bottom: 8rpx;
}
.create-postings-scroll {
  max-height: 40vh;
}

/* ── 货件列表弹窗(2026-11-02) ── */
.postings-sheet {
  max-height: 88vh;
}
.postings-scroll {
  max-height: 64vh;
}
.sheet-title {
  align-items: center;
}
.sheet-title-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sheet-close {
  font-size: 30rpx;
  color: #86909c;
  padding: 0 8rpx;
  cursor: pointer;
}
.ship-deadline {
  font-size: 20rpx;
  padding: 4rpx 12rpx;
  border-radius: 8rpx;
  background: #f2f3f5;
  color: #4e5969;
  white-space: nowrap;
}
.ship-deadline.urgent {
  background: #fff7e6;
  color: #d46b08;
}
.ship-deadline.overdue {
  background: #ffece8;
  color: #f53f3f;
}

/* ── 预览 ── */
.preview-sheet {
  align-items: center;
}
.preview-img {
  width: 70%;
  border-radius: 12rpx;
  box-shadow: 0 4rpx 20rpx rgba(0, 0, 0, 0.08);
}
.preview-nav {
  display: flex;
  gap: 16rpx;
  margin-top: 20rpx;
}

/* ── 联系方式配置 ── */
.config-sheet {
  max-height: 88vh;
}
.config-scroll {
  max-height: 60vh;
}
.config-item {
  background: #f7f8fa;
  border-radius: 12rpx;
  padding: 20rpx;
  margin-bottom: 16rpx;
}
.config-item-head {
  display: flex;
  justify-content: space-between;
  margin-bottom: 12rpx;
}
.config-def {
  font-size: 24rpx;
  color: #d46b08;
}
.config-remove {
  font-size: 24rpx;
  color: #ff4d4f;
}
</style>