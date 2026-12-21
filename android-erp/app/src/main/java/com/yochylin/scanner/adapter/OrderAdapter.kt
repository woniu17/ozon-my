package com.yochylin.scanner.adapter

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.text.InputType
import android.text.SpannableString
import android.text.style.ForegroundColorSpan
import android.text.style.RelativeSizeSpan
import android.text.style.StyleSpan
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.yochylin.scanner.showImagePreview
import com.yochylin.scanner.R
import com.yochylin.scanner.model.Pkg
import com.yochylin.scanner.model.PurchaseLink
import com.yochylin.scanner.model.packageCount
import com.yochylin.scanner.model.packagesDisplay
import com.yochylin.scanner.setRoundedBg

private const val O_COLOR_PRIMARY = "#165dff"
private const val O_COLOR_WARN = "#d97706"
private const val O_COLOR_OK = "#00b42a"
private const val O_COLOR_ERR = "#f53f3f"
private const val O_COLOR_MUTE = "#86909c"
private const val O_COLOR_TEXT = "#1f2329"

/** 订单处理列表适配器 */
class OrderAdapter(private val callbacks: Callbacks) : RecyclerView.Adapter<OrderAdapter.VH>() {

    interface Callbacks {
        fun onCopy(text: String, label: String)
        fun onOpenDetail(pkg: Pkg)
        fun onSearchSku(sku: String)
        fun onSubmitShip(pkg: Pkg, weightG: Int)
        fun onOpenLabel(pkg: Pkg)
        fun onCorrectWeight(pkg: Pkg, weightG: Int)
        /** 点击卡片标签/备注区:编辑标签与备注(2026-10-27,对齐 Web 行内编辑) */
        fun onEditMeta(pkg: Pkg)
    }

    private val list = mutableListOf<Pkg>()

    fun setList(items: List<Pkg>) {
        val oldList = list.toList()
        val diff = DiffUtil.calculateDiff(object : DiffUtil.Callback() {
            override fun getOldListSize() = oldList.size
            override fun getNewListSize() = items.size
            override fun areItemsTheSame(oldPos: Int, newPos: Int): Boolean {
                val a = oldList[oldPos]
                val b = items[newPos]
                return if (a.id.isNotEmpty() || b.id.isNotEmpty()) a.id == b.id else a.postingNumber == b.postingNumber
            }
            override fun areContentsTheSame(oldPos: Int, newPos: Int) = oldList[oldPos] == items[newPos]
        })
        list.clear()
        list.addAll(items)
        diff.dispatchUpdatesTo(this)
    }

    fun append(items: List<Pkg>) {
        val start = list.size
        list.addAll(items)
        notifyItemRangeInserted(start, items.size)
    }

    /** 标签/备注保存成功后局部更新卡片(2026-10-27,对齐 Web 乐观更新) */
    fun updateMeta(packageId: String, note: String?, tags: List<String>?) {
        val idx = list.indexOfFirst { it.id == packageId }
        if (idx >= 0) {
            list[idx] = list[idx].copy(note = note, tags = tags)
            notifyItemChanged(idx)
        }
    }

    override fun getItemCount(): Int = list.size

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
        val view = LayoutInflater.from(parent.context).inflate(R.layout.item_order, parent, false)
        return VH(view)
    }

    override fun onBindViewHolder(holder: VH, position: Int) {
        holder.bind(list[position])
    }

    inner class VH(view: View) : RecyclerView.ViewHolder(view) {
        private val context: Context = view.context
        private val inflater = LayoutInflater.from(context)

        private val oStore: TextView = view.findViewById(R.id.oStore)
        private val oPosting: TextView = view.findViewById(R.id.oPosting)
        private val copyOrderPosting: TextView = view.findViewById(R.id.copyOrderPosting)
        private val oSplitBadge: TextView = view.findViewById(R.id.oSplitBadge)
        private val oOpTag: TextView = view.findViewById(R.id.oOpTag)
        private val oMetaContainer: LinearLayout = view.findViewById(R.id.oMetaContainer)
        private val oExtContainer: LinearLayout = view.findViewById(R.id.oExtContainer)
        private val oTags: TextView = view.findViewById(R.id.oTags)
        private val oNote: TextView = view.findViewById(R.id.oNote)
        private val oProdContainer: LinearLayout = view.findViewById(R.id.oProdContainer)
        private val oPurchaseContainer: LinearLayout = view.findViewById(R.id.oPurchaseContainer)
        private val oPurchaseTag: TextView = view.findViewById(R.id.oPurchaseTag)
        private val oArrivedTag: TextView = view.findViewById(R.id.oArrivedTag)
        private val oFootAmts: TextView = view.findViewById(R.id.oFootAmts)
        private val oSplitSave: TextView = view.findViewById(R.id.oSplitSave)
        private val oActionArea: LinearLayout = view.findViewById(R.id.oActionArea)
        private val oTimeContainer: LinearLayout = view.findViewById(R.id.oTimeContainer)

        fun bind(pkg: Pkg) {
            itemView.setOnClickListener { callbacks.onOpenDetail(pkg) }

            oStore.text = pkg.storeName
            oStore.visibility = if (pkg.storeName.isNullOrBlank()) View.GONE else View.VISIBLE

            oPosting.text = pkg.postingNumber
            oPosting.setTextColor(if (isQcPosting(pkg.postingNumber)) Color.parseColor("#d93026") else Color.parseColor(O_COLOR_TEXT))
            oPosting.visibility = if (pkg.postingNumber.isNullOrBlank()) View.GONE else View.VISIBLE

            // 货件号复制(对齐 H5 订单处理列表)
            copyOrderPosting.visibility = if (pkg.postingNumber.isNullOrBlank()) View.GONE else View.VISIBLE
            if (copyOrderPosting.visibility == View.VISIBLE) {
                copyOrderPosting.textSize = 11f
                copyOrderPosting.setTextColor(Color.parseColor("#165dff"))
                copyOrderPosting.setRoundedBg(Color.parseColor("#eef4ff"), 6f)
                copyOrderPosting.setPadding(12.dp2px(context), 6.dp2px(context), 12.dp2px(context), 6.dp2px(context))
                copyOrderPosting.layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { leftMargin = 8.dp2px(context) }
            }
            copyOrderPosting.setOnClickListener {
                pkg.postingNumber?.let { callbacks.onCopy(it, "货件号") }
            }

            // 子件/母件徽标
            when {
                !pkg.parentId.isNullOrBlank() -> {
                    oSplitBadge.text = "子件(母件 ${pkg.parentId})"
                    oSplitBadge.setTextColor(Color.parseColor("#b45309"))
                    oSplitBadge.setRoundedBg(Color.parseColor("#fff7e6"))
                    oSplitBadge.visibility = View.VISIBLE
                }
                pkg.hasChildren -> {
                    oSplitBadge.text = "母件"
                    oSplitBadge.setTextColor(Color.parseColor("#4338ca"))
                    oSplitBadge.setRoundedBg(Color.parseColor("#eef2ff"))
                    oSplitBadge.visibility = View.VISIBLE
                }
                else -> oSplitBadge.visibility = View.GONE
            }

            // 状态标签（搁置前缀）
            val op = opTagInfo(pkg)
            oOpTag.text = if (pkg.isIgnored) "搁置 · ${op.first}" else op.first
            oOpTag.setTextColor(Color.parseColor(op.second))
            oOpTag.setRoundedBg(Color.parseColor(oSoftBg(op.second)))
            oOpTag.visibility = View.VISIBLE

            // 货件扩展信息(2026-11-11,对齐 Web):二维码 + 发运单/OGL 快递单号
            bindExtInfo(pkg)

            // 标签/备注(2026-10-27,对齐 Web 行内编辑):常驻灰条展示,点击弹窗编辑
            val tags = pkg.tags?.filter { it.isNotBlank() }.orEmpty()
            val note = pkg.note?.trim().orEmpty()
            if (tags.isEmpty() && note.isEmpty()) {
                oTags.text = "标签/备注:点击添加"
                oTags.visibility = View.VISIBLE
                oNote.visibility = View.GONE
            } else {
                oTags.text = if (tags.isEmpty()) "" else "🏷 " + tags.joinToString(" · ")
                oTags.visibility = if (tags.isEmpty()) View.GONE else View.VISIBLE
                oNote.text = if (note.isEmpty()) "" else "📝 " + note
                oNote.visibility = if (note.isEmpty()) View.GONE else View.VISIBLE
            }
            oMetaContainer.visibility = View.VISIBLE
            oMetaContainer.setOnClickListener { callbacks.onEditMeta(pkg) }

            // 产品行
            oProdContainer.removeAllViews()
            val items = pkg.items
            if (items.isNullOrEmpty()) {
                oProdContainer.addView(emptyText("—"))
            } else {
                for (it in items) {
                    // 列表商品名优先显示本系统别名(2026-12-20,订单详情可设置)
                    val displayTitle = it.customAlias?.takeIf { alias -> alias.isNotBlank() } ?: it.title
                    oProdContainer.addView(buildProductRow(it.picUrl, displayTitle, it.sku, it.offerId, it.price, it.quantity, it.sku))
                }
            }

            // 采购物流轨迹(2026-10-17,对齐 Web/H5:每采购单展示物流公司+单号+最新轨迹+超时高亮)
            bindPurchaseLogistics(pkg)

            // 采购状态 / 到货
            val purchaseStatus = pkg.purchaseStatus
            if (purchaseStatus == "none") {
                oPurchaseTag.text = "未采购"
                oPurchaseTag.setTextColor(Color.parseColor(O_COLOR_MUTE))
                oPurchaseTag.setRoundedBg(Color.parseColor("#f2f3f5"))
                oPurchaseTag.visibility = View.VISIBLE
            } else {
                oPurchaseTag.text = "已采购"
                oPurchaseTag.setTextColor(Color.parseColor(O_COLOR_OK))
                oPurchaseTag.setRoundedBg(Color.parseColor("#e8ffea"))
                oPurchaseTag.visibility = View.VISIBLE
            }
            if (!pkg.arrivedAt.isNullOrBlank()) {
                oArrivedTag.text = "已到货"
                oArrivedTag.setTextColor(Color.parseColor(O_COLOR_WARN))
                oArrivedTag.setRoundedBg(Color.parseColor("#fff7e6"))
                oArrivedTag.visibility = View.VISIBLE
            } else {
                oArrivedTag.visibility = View.GONE
            }

            oFootAmts.text = buildString {
                append("订单 ").append(fmtMoney(pkg.orderAmount))
                append("  采购 ").append(fmtMoney(pkg.totalPurchaseAmount))
                append("  ").append(pkg.weightG?.let { "${fmtNum(it)}g" } ?: "—")
            }

            // OGL 拆包省钱提示(2026-11):applicable 时显示,点击进详情看公式
            // 2026-11-03:去掉字面 ¥(fmtMoney 已带 ¥);saving 且 saveCny>0 才显示「省」,否则「整件更省·拆包贵」
            // 2026-11-13:整件与拆包后各包裹同属一个等级时,与详情页一致提示简洁"不拆单"
            val sa = pkg.splitAnalysis
            if (sa?.applicable == true) {
                val saving = sa.saving == true && (sa.saveCny ?: 0.0) > 0
                val sameGroup = sa.splitEligible == true &&
                    sa.whole?.groupName != null &&
                    sa.best?.packages?.isNotEmpty() == true &&
                    sa.best.packages.all { it.groupName == sa.whole.groupName }
                oSplitSave.visibility = View.VISIBLE
                oSplitSave.text = buildString {
                    when {
                        !sa.splitEligible -> append("整件OGL ").append(fmtMoney(sa.whole?.totalCny ?: sa.whole?.deliveryCny))
                        sameGroup -> append("不拆单,整件与拆单同属一等级")
                        saving -> append("拆").append(sa.packagesCount ?: 0).append("包省 ").append(fmtMoney(sa.saveCny))
                        else -> append("整件更省 · 拆").append(sa.packagesCount ?: 0).append("包贵 ")
                            .append(fmtMoney(Math.abs(sa.saveCny ?: 0.0)))
                    }
                    if (sa.splitEligible && !sameGroup) append(if (sa.operable) " · 可拆包" else " · 已发货")
                }
                if (sa.operable && sa.splitEligible && !sameGroup) {
                    oSplitSave.setTextColor(Color.parseColor("#16a34a"))
                    oSplitSave.setRoundedBg(Color.parseColor("#e8ffea"))
                } else {
                    oSplitSave.setTextColor(Color.parseColor("#86b78e"))
                    oSplitSave.setRoundedBg(Color.parseColor("#f4faf5"))
                }
                oSplitSave.setOnClickListener { callbacks.onOpenDetail(pkg) }
            } else {
                oSplitSave.visibility = View.GONE
                oSplitSave.setOnClickListener(null)
            }

            // 操作区（重量输入/提交发货/面单）
            bindActions(pkg)

            // 时间行
            buildTimeRows(pkg)
        }

        /**
         * 货件扩展信息(2026-11-11,对齐 Web 订单处理页):
         * - 二维码行:op_posting_barcode 面单条码(紫色 mono)+ 复制
         * - 发运单行:每个活跃发运关联一行,发运单号 + OGL 快递单号,各自带复制
         * 有任一内容才显示容器。
         */
        private fun bindExtInfo(pkg: Pkg) {
            oExtContainer.removeAllViews()
            var hasAny = false

            val barcode = pkg.barcode?.trim().orEmpty()
            if (barcode.isNotEmpty()) {
                addExtRow("二维码", listOf(ExtValue(barcode, "二维码", 0xFF6D28D9.toInt())))
                hasAny = true
            }

            // 发运单:carriageLinks 由后端读时 join 派生(跨店大包实际发出 + Ozon 补登记)
            val links = pkg.carriageLinks.orEmpty().filter { !it.trackingNumber.isNullOrBlank() }
            for (l in links) {
                val values = mutableListOf<ExtValue>()
                val carriageId = l.carriageId?.toString().orEmpty()
                if (carriageId.isNotEmpty()) {
                    values.add(ExtValue(carriageId, "发运单号"))
                }
                val tracking = l.trackingNumber.orEmpty()
                values.add(ExtValue(tracking, "OGL 快递单号"))
                addExtRow("发运单", values)
                hasAny = true
            }

            oExtContainer.visibility = if (hasAny) View.VISIBLE else View.GONE
        }

        /** 扩展信息行:label 固定宽 + 若干值(mono),带可选复制按钮 */
        private fun addExtRow(label: String, values: List<ExtValue>) {
            val row = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            val labelTv = TextView(context).apply {
                text = label
                setTextColor(Color.parseColor(O_COLOR_MUTE))
                textSize = 11f
                typeface = Typeface.DEFAULT_BOLD
            }
            row.addView(labelTv, LinearLayout.LayoutParams(48.dp2px(context), ViewGroup.LayoutParams.WRAP_CONTENT))

            for (v in values) {
                val valueTv = TextView(context).apply {
                    text = v.text
                    setTextColor(v.color)
                    textSize = 11f
                    typeface = Typeface.MONOSPACE
                }
                row.addView(valueTv, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    leftMargin = 4.dp2px(context)
                })

                val copyLabel = v.copyLabel
                if (!copyLabel.isNullOrBlank()) {
                    val copyTv = TextView(context).apply {
                        text = "复制"
                        textSize = 10f
                        setTextColor(Color.parseColor("#165dff"))
                        setRoundedBg(Color.parseColor("#eef4ff"), 4f)
                        setPadding(8.dp2px(context), 2.dp2px(context), 8.dp2px(context), 2.dp2px(context))
                    }
                    copyTv.setOnClickListener { callbacks.onCopy(v.text, copyLabel) }
                    row.addView(copyTv, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                        leftMargin = 6.dp2px(context)
                    })
                }
            }
            oExtContainer.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = 2.dp2px(context)
            })
        }

        private fun bindPurchaseLogistics(pkg: Pkg) {
            val links = pkg.purchaseLinks
            if (links.isNullOrEmpty()) {
                oPurchaseContainer.visibility = View.GONE
                return
            }
            oPurchaseContainer.removeAllViews()
            for (l in links) {
                oPurchaseContainer.addView(buildPurchaseRow(l))
            }
            oPurchaseContainer.visibility = View.VISIBLE
        }

        private fun buildPurchaseRow(l: PurchaseLink): View {
            val row = inflater.inflate(R.layout.item_purchase, oPurchaseContainer, false) as LinearLayout
            val platformTv: TextView = row.findViewById(R.id.purchasePlatform)
            val snTv: TextView = row.findViewById(R.id.purchaseSn)
            val copyTv: TextView = row.findViewById(R.id.copyPurchaseSn)
            val copyLogistics: TextView = row.findViewById(R.id.copyLogistics)
            val sellerTv: TextView = row.findViewById(R.id.purchaseSeller)
            val timeTv: TextView = row.findViewById(R.id.purchaseTime)
            val amountTv: TextView = row.findViewById(R.id.purchaseAmount)
            val logisticsTv: TextView = row.findViewById(R.id.purchaseLogistics)
            val traceTv: TextView = row.findViewById(R.id.purchaseTrace)
            val unshippedAlert: TextView = row.findViewById(R.id.purchaseUnshippedAlert)
            val staleAlert: TextView = row.findViewById(R.id.logisticsStaleAlert)

            platformTv.text = platformLabel(l.platform)
            platformTv.visibility = if (l.platform.isNullOrBlank()) View.GONE else View.VISIBLE
            snTv.text = l.purchaseSn ?: "#${l.id}"
            copyTv.setOnClickListener {
                l.purchaseSn?.let { callbacks.onCopy(it, "采购订单号") }
            }

            val count = l.items?.sumOf { (it.number ?: it.num ?: 1.0) } ?: 0.0

            // 采购时间 + 发货状态(2026-10-28 第二行)
            val poTime = l.poPayAt ?: l.poGmtCreate
            timeTv.text = buildString {
                append("采购时间:").append(fmtTimeWithWeekday(poTime))
                if (!poTime.isNullOrBlank()) append("  ")
                append("发货状态:").append(poStatusLabel(l.poStatus))
            }
            timeTv.visibility = if (poTime.isNullOrBlank() && l.poStatus.isNullOrBlank()) View.GONE else View.VISIBLE

            // 采购卖家 + 采购买家账号(2026-10-28 第三行,对齐 Web 采购卡):卖家名来自平台搜索补全回填
            sellerTv.text = buildString {
                append("采购卖家:").append(l.sellerName ?: "—")
                if (!l.buyerAccount.isNullOrBlank()) append("  采购买家:").append(l.buyerAccount)
            }
            sellerTv.visibility = if (l.sellerName.isNullOrBlank() && l.buyerAccount.isNullOrBlank()) View.GONE else View.VISIBLE

            // 采购金额 + 采购数量(2026-10-28 第四行)
            amountTv.text = buildString {
                append("采购金额:").append(fmtMoney(l.allocatedAmount))
                if (count > 0) append("  采购数量:×").append(fmtNum(count))
            }
            amountTv.visibility = if (l.allocatedAmount == null && count <= 0) View.GONE else View.VISIBLE

            val hasLogisticsNo = !l.poLogisticsNo.isNullOrBlank()
            // 2026-11-08:拼多多一单多包裹,主行显示主单号+等N个,第二行列出其余全部单号
            val multi = l.packageCount > 1
            val logistics = if (hasLogisticsNo) {
                buildString {
                    append("物流:").append(l.poLogisticsCompany ?: "").append(" ").append(l.poLogisticsNo)
                    if (multi) append("（等").append(l.packageCount).append("个）")
                    l.packagesDisplay?.let { append("\n包裹:").append(it) }
                }
            } else "未同步"
            logisticsTv.text = "物流:$logistics"
            logisticsTv.visibility = View.VISIBLE
            logisticsTv.setTextColor(if (hasLogisticsNo) 0xFF86909C.toInt() else 0xFFC9CDD4.toInt())

            // 最新物流轨迹摘要:有物流单号且存在最新轨迹时展示一行
            val traceDesc = l.lastTraceDesc?.trim()
            if (hasLogisticsNo && !traceDesc.isNullOrBlank()) {
                traceTv.text = "最新:$traceDesc"
                traceTv.visibility = View.VISIBLE
            } else {
                traceTv.visibility = View.GONE
            }

            // 复制快递单号
            copyLogistics.visibility = if (hasLogisticsNo) View.VISIBLE else View.GONE
            copyLogistics.setOnClickListener {
                l.poLogisticsNo?.let { callbacks.onCopy(it, "快递单号") }
            }

            // 采购超24h未发货高亮(2026-10-17,对齐 Web 快速筛选)
            val unshippedHours = if (l.poStatus == "wait_pay" || l.poStatus == "wait_send") {
                hoursSince(parseIsoTime(l.poPayAt ?: l.poGmtCreate))
            } else 0L
            if (unshippedHours > 24) {
                unshippedAlert.text = "⚠ 采购下单 ${unshippedHours}h 未发货"
                unshippedAlert.setRoundedBg(0xFFFFECE8.toInt(), 6f)
                unshippedAlert.visibility = View.VISIBLE
            } else {
                unshippedAlert.visibility = View.GONE
            }

            // 物流超24h未揽收高亮(2026-10-18 口径:含揽收词或任意真实物流轨迹词即视为已揽收)
            val traceJson = l.traceJson ?: ""
            val pickedUp = traceJson.contains("揽收") || traceJson.contains("揽件") ||
                traceJson.contains("已取件") || traceJson.contains("已收取") || traceJson.contains("已收件") ||
                traceJson.contains("快件") || traceJson.contains("包裹") ||
                traceJson.contains("到达") || traceJson.contains("离开") || traceJson.contains("发往") ||
                traceJson.contains("派送") || traceJson.contains("派件") ||
                traceJson.contains("签收") || traceJson.contains("暂存") ||
                traceJson.contains("已收入") || traceJson.contains("抵达")
            val staleHours = if (hasLogisticsNo && !pickedUp) {
                hoursSince(parseIsoTime(l.poSendAt ?: l.poGmtCreate))
            } else 0L
            if (staleHours > 24) {
                staleAlert.text = "🚚 物流 ${staleHours}h 未揽收"
                staleAlert.setRoundedBg(0xFFFFF7E8.toInt(), 6f)
                staleAlert.visibility = View.VISIBLE
            } else {
                staleAlert.visibility = View.GONE
            }

            return row
        }

        private fun buildProductRow(
            picUrl: String?, title: String?, sku: String?, offerId: String?,
            price: Double?, quantity: Double?, skuText: String?
        ): View {
            val row = inflater.inflate(R.layout.item_product, oProdContainer, false) as LinearLayout
            val img: ImageView = row.findViewById(R.id.prodImg)
            val titleTv: TextView = row.findViewById(R.id.prodTitle)
            val skuTv: TextView = row.findViewById(R.id.prodSku)
            val offerTv: TextView = row.findViewById(R.id.prodOffer)
            val priceTv: TextView = row.findViewById(R.id.prodPrice)
            val copySku: TextView = row.findViewById(R.id.copySku)
            val copyOffer: TextView = row.findViewById(R.id.copyOffer)

            if (picUrl.isNullOrBlank()) {
                img.setImageDrawable(null)
            } else {
                img.load(picUrl)
            }
            // 点击商品图放大预览
            img.setOnClickListener { row.context.showImagePreview(picUrl) }
            titleTv.text = title ?: "—"
            skuTv.text = "SKU:${sku ?: "—"}"
            skuTv.setTextColor(Color.parseColor("#165dff"))
            skuTv.setOnClickListener {
                skuText?.takeIf { it.isNotBlank() }?.let { callbacks.onSearchSku(it) }
            }
            offerTv.text = "Offer ID:${offerId ?: "—"}"
            val qty = quantity ?: 0.0
            val qtyText = fmtNum(quantity)
            val base = buildString {
                append("单价 ").append(fmtMoney(price))
                append(" ×").append(qtyText)
            }
            if (qty > 1) {
                // 多件商品:数量红色加粗,字号加大一倍(2026-10-17)
                priceTv.text = SpannableString(base).apply {
                    val start = base.length - qtyText.length
                    setSpan(StyleSpan(Typeface.BOLD), start, base.length, SpannableString.SPAN_EXCLUSIVE_EXCLUSIVE)
                    setSpan(ForegroundColorSpan(Color.parseColor("#F53F3F")), start, base.length, SpannableString.SPAN_EXCLUSIVE_EXCLUSIVE)
                    setSpan(RelativeSizeSpan(2f), start, base.length, SpannableString.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
            } else {
                priceTv.text = base
            }

            // 复制小图标(对齐 H5:SKU / Offer ID)
            copySku.visibility = if (sku.isNullOrBlank()) View.GONE else View.VISIBLE
            if (copySku.visibility == View.VISIBLE) {
                copySku.textSize = 11f
                copySku.setTextColor(Color.parseColor("#165dff"))
                copySku.setRoundedBg(Color.parseColor("#eef4ff"), 6f)
                copySku.setPadding(12.dp2px(context), 6.dp2px(context), 12.dp2px(context), 6.dp2px(context))
                copySku.layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { leftMargin = 8.dp2px(context) }
            }
            copySku.setOnClickListener { sku?.let { callbacks.onCopy(it, "SKU") } }
            copyOffer.visibility = if (offerId.isNullOrBlank()) View.GONE else View.VISIBLE
            if (copyOffer.visibility == View.VISIBLE) {
                copyOffer.textSize = 11f
                copyOffer.setTextColor(Color.parseColor("#165dff"))
                copyOffer.setRoundedBg(Color.parseColor("#eef4ff"), 6f)
                copyOffer.setPadding(12.dp2px(context), 6.dp2px(context), 12.dp2px(context), 6.dp2px(context))
                copyOffer.layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { leftMargin = 8.dp2px(context) }
            }
            copyOffer.setOnClickListener { offerId?.let { callbacks.onCopy(it, "Offer ID") } }

            return row
        }

        private fun bindActions(pkg: Pkg) {
            oActionArea.removeAllViews()
            // 列表不再展示提交发货/面单/更正重量等操作，统一到订单详情页处理
        }

        private fun actionButton(text: String, color: String, onClick: () -> Unit): TextView {
            return TextView(context).apply {
                this.text = text
                setTextColor(Color.WHITE)
                textSize = 12f
                setBackgroundColor(Color.parseColor(color))
                setPadding(16, 10, 16, 10)
                val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                lp.leftMargin = 8
                layoutParams = lp
                setOnClickListener { onClick() }
            }
        }

        /**
         * 时间行(2026-11-03 v4 统一口径,对齐 Web 订单处理页):
         * 固定顺序 下单→取消提示→入库→最迟→剩发/已超时→打单→交运→揽收→签收→退款→利润。
         * - 下单:始终展示(订单必有)
         * - 取消提示:仅已取消订单,展示「发货后取消/发货前取消」(红色,替代最迟/剩发倒计时)
         * - 入库/打单:本地处理时间,有值才显示
         * - 最迟/剩发:未交运、非取消且有最晚发货时间才显示(取消后无发货义务,倒计时无意义)
         * - 交运:已交运或有交运标记才显示(发运时间优先,历史打单/面单兜底,集运时间最后)
         * - 揽收/签收/退款:对应环节已发生才显示
         * - 利润:非取消且有 profit 才显示(取消订单利润=−采购,无展示意义)
         */
        private fun buildTimeRows(pkg: Pkg) {
            oTimeContainer.removeAllViews()
            val cancelled = pkg.operateStatus == "cancelled" || pkg.ozonStatus == "cancelled"
            // 已交运:与 Web 一致,isShipped 或已有发运时间(仅打单不算交运,仍展示倒计时)
            val hasShipTime = pkg.isShipped || !pkg.dispatchedAt.isNullOrBlank()

            // 下单(始终)
            addTimeRow(oTimeContainer, "下单", fmtTimeWithWeekday(pkg.inProcessAt))

            // 已取消:发货前/发货后提示(红色)
            if (cancelled) {
                val afterShip = pkg.cancelledAfterShip == true
                addTimeRow(oTimeContainer, "取消", if (afterShip) "发货后取消" else "发货前取消", true)
            }

            // 入库(本地处理时间,有值才显示)
            if (!pkg.stockedAt.isNullOrBlank()) {
                addTimeRow(oTimeContainer, "入库", fmtTimeWithWeekday(pkg.stockedAt))
            }

            // 最迟 + 剩发/已超时(未交运、非取消、有最晚发货时间)
            if (!cancelled && !hasShipTime && !pkg.shipmentDate.isNullOrBlank()) {
                addTimeRow(oTimeContainer, "最迟", fmtTimeWithWeekday(pkg.shipmentDate))
                // 2026-10-15:剩发 <24小时 或 已超时时红色加粗醒目(urgent)
                val cd = countdownText(pkg.shipmentDate)
                addTimeRow(oTimeContainer, if (cd.overdue) "已超时" else "剩发", cd.text, cd.urgent)
            }

            // 打单(历史已交运数据 waybill_printed_at 已回填到 dispatched_at,两值相等不再重复)
            addPrintedTimeRow(pkg)

            // 交运
            if (hasShipTime || !pkg.waybillPrintedAt.isNullOrBlank()) {
                addTimeRow(oTimeContainer, "交运", fmtTimeWithWeekday(pkg.dispatchedAt ?: pkg.waybillPrintedAt ?: pkg.shippedAt))
            }

            // 揽收(集运)
            if (!pkg.deliveringDate.isNullOrBlank()) {
                addTimeRow(oTimeContainer, "揽收", fmtTimeWithWeekday(pkg.deliveringDate))
            }

            // 签收
            if (!pkg.deliveredAt.isNullOrBlank()) {
                addTimeRow(oTimeContainer, "签收", fmtTimeWithWeekday(pkg.deliveredAt))
            }

            // 退款(退货)
            if (!pkg.returnAt.isNullOrBlank()) {
                addTimeRow(oTimeContainer, "退款", fmtTimeWithWeekday(pkg.returnAt))
            }

            // 利润(取消订单不展示)
            if (!cancelled && pkg.profit != null) {
                addTimeRow(oTimeContainer, profitLabelOf(pkg), fmtMoney(pkg.profit.profit), false, profitColor(pkg.profit.profit))
            }

            // 没有任何时间行时隐藏容器(理论上下单必有,防御空数据)
            oTimeContainer.visibility = if (oTimeContainer.childCount == 0) View.GONE else View.VISIBLE
        }

        private fun addTimeRow(container: LinearLayout, key: String, value: CharSequence, overdue: Boolean = false, valueColor: Int = Color.parseColor(O_COLOR_TEXT)) {
            val row = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
            }
            val k = TextView(context).apply {
                text = key
                setTextColor(if (overdue) Color.parseColor(O_COLOR_ERR) else Color.parseColor(O_COLOR_MUTE))
                textSize = 11f
            }
            val v = TextView(context).apply {
                text = value
                setTextColor(if (overdue) Color.parseColor(O_COLOR_ERR) else valueColor)
                textSize = 11f
            }
            val kLp = LinearLayout.LayoutParams(120.dp2px(context), ViewGroup.LayoutParams.WRAP_CONTENT)
            row.addView(k, kLp)
            row.addView(v, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            container.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }

        /** 打单时间行(2026-11):历史已交运数据 waybill_printed_at 已回填到 dispatched_at(两值相等),不再重复展示 */
        private fun addPrintedTimeRow(pkg: Pkg) {
            val printed = pkg.waybillPrintedAt
            if (!printed.isNullOrBlank() && (pkg.dispatchedAt.isNullOrBlank() || printed != pkg.dispatchedAt)) {
                addTimeRow(oTimeContainer, "打单", fmtTimeWithWeekday(printed))
            }
        }

        private fun emptyText(text: String): TextView {
            return TextView(context).apply {
                this.text = text
                setTextColor(Color.parseColor(O_COLOR_MUTE))
                textSize = 11f
            }
        }
    }
}

// ── 辅助 ──
private fun opTagInfo(pkg: Pkg): Pair<String, String> {
    if (pkg.isReturned) return "已退货" to O_COLOR_ERR
    return when (pkg.operateStatus) {
        "wait_process" -> "待采购" to O_COLOR_WARN
        "wait_stock" -> "待入库" to O_COLOR_PRIMARY
        "wait_stick" -> "待打单" to O_COLOR_PRIMARY
        "wait_dispatch" -> "待发运" to O_COLOR_PRIMARY
        "dispatching" -> "交运中" to O_COLOR_PRIMARY
        "delivering" -> "集运中" to O_COLOR_OK
        "signed" -> "已签收" to O_COLOR_OK
        "settled" -> "已成功" to O_COLOR_OK
        "returned" -> "已退货" to O_COLOR_ERR
        "cancelled" -> "已取消" to O_COLOR_ERR
        else -> (pkg.operateStatus ?: "—") to O_COLOR_MUTE
    }
}

private fun oSoftBg(color: String): String = when (color) {
    O_COLOR_PRIMARY -> "#eef4ff"
    O_COLOR_WARN -> "#fff7e6"
    O_COLOR_OK -> "#e8ffea"
    O_COLOR_ERR -> "#ffece8"
    else -> "#f2f3f5"
}

private fun isQcPosting(sn: String?): Boolean {
    val s = sn ?: ""
    return s.startsWith("02131") || s.startsWith("024785")
}

private fun profitColor(v: Double?): Int {
    if (v == null) return Color.parseColor(O_COLOR_MUTE)
    return if (v > 0) Color.parseColor(O_COLOR_OK) else if (v < 0) Color.parseColor(O_COLOR_ERR) else Color.parseColor(O_COLOR_MUTE)
}

private fun profitLabelOf(pkg: Pkg): String {
    val p = pkg.profit ?: return "利润"
    if (p.cancelled == true) return "利润"
    return if (p.estimated == false) "利润实" else "预估利润"
}

/** 倒计时(2026-10-15 扩展):overdue=已超时, urgent=需醒目(超时 或 剩余不足24小时), text=倒计时文本,精度到分钟 */
data class Countdown(val overdue: Boolean, val urgent: Boolean, val text: String)

fun countdownText(shipmentDate: String?): Countdown {
    if (shipmentDate.isNullOrBlank()) return Countdown(false, false, "—")
    val end = parseIsoTime(shipmentDate) ?: return Countdown(false, false, "—")
    val diff = end - System.currentTimeMillis()
    val overdue = diff < 0
    val abs = kotlin.math.abs(diff)
    val days = abs / 86400000L
    val hours = (abs % 86400000L) / 3600000L
    val mins = (abs % 3600000L) / 60000L
    val text = when {
        days > 0 -> "${days}天${hours}小时${mins}分"
        hours > 0 -> "${hours}小时${mins}分"
        else -> "${mins}分"
    }
    return Countdown(overdue, overdue || diff < 86400000L, text)
}

/** 扩展信息行值(2026-11-11):text=显示即复制文本, copyLabel=复制提示标签, color=文字颜色 */
private data class ExtValue(
    val text: String,
    val copyLabel: String?,
    val color: Int = Color.parseColor(O_COLOR_TEXT),
)

private fun Int.dp2px(context: Context): Int {
    return (this * context.resources.displayMetrics.density + 0.5f).toInt()
}