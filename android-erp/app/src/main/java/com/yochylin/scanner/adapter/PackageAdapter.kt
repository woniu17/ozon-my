package com.yochylin.scanner.adapter

import android.app.AlertDialog
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.text.InputType
import android.text.Spannable
import android.text.SpannableString
import android.text.SpannableStringBuilder
import android.text.style.ForegroundColorSpan
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.yochylin.scanner.R
import com.yochylin.scanner.model.Pkg
import com.yochylin.scanner.model.PurchaseLink
import com.yochylin.scanner.model.packageCount
import com.yochylin.scanner.model.packagesDisplay
import com.yochylin.scanner.setRoundedBg
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale

private const val COLOR_PRIMARY = "#165dff"
private const val COLOR_WARN = "#d97706"
private const val COLOR_OK = "#00b42a"
private const val COLOR_ERR = "#f53f3f"
private const val COLOR_MUTE = "#86909c"
private const val COLOR_TEXT = "#1f2329"

/** 主列表适配器：订单卡片 + 发货记录区块 */
class PackageAdapter(private val callbacks: Callbacks) :
    RecyclerView.Adapter<RecyclerView.ViewHolder>() {

    interface Callbacks {
        fun onCopy(text: String, label: String)
        fun onShipPackage(pkg: Pkg)
        fun onSubmitShip(pkg: Pkg, weightG: Int)
        fun onOpenLabel(pkg: Pkg)
        fun onPrintLabel(pkg: Pkg)
        fun onPreviewLabel(pkg: Pkg)
        fun onCorrectWeight(pkg: Pkg, weightG: Int)
        /** 拍照建包(2026-11-11):调起相机拍货件包装并上传后台 */
        fun onTakeShipPhoto(pkg: Pkg)
        fun onSwitchRecordTab(tab: String)
        fun onRefreshRecords()
    }

    sealed class Item {
        data class PkgItem(val pkg: Pkg) : Item()
        data class RecordHeader(val tab: String, val countToday: Int, val countYesterday: Int) : Item()
        data class RecordRow(val rec: Pkg) : Item()
    }

    companion object {
        private const val TYPE_PKG = 0
        private const val TYPE_REC_HEADER = 1
        private const val TYPE_REC_ROW = 2
    }

    private val items = mutableListOf<Item>()

    fun setData(packages: List<Pkg>, records: List<Pkg>, tab: String, countToday: Int, countYesterday: Int) {
        val oldItems = items.toList()
        val newItems = ArrayList<Item>(packages.size + records.size + 1)
        for (p in packages) newItems.add(Item.PkgItem(p))
        newItems.add(Item.RecordHeader(tab, countToday, countYesterday))
        for (r in records) newItems.add(Item.RecordRow(r))

        val diff = DiffUtil.calculateDiff(object : DiffUtil.Callback() {
            override fun getOldListSize() = oldItems.size
            override fun getNewListSize() = newItems.size
            override fun areItemsTheSame(oldPos: Int, newPos: Int): Boolean {
                val a = oldItems[oldPos]
                val b = newItems[newPos]
                return when {
                    a is Item.PkgItem && b is Item.PkgItem -> a.pkg.id == b.pkg.id && a.pkg.postingNumber == b.pkg.postingNumber
                    a is Item.RecordHeader && b is Item.RecordHeader -> true
                    a is Item.RecordRow && b is Item.RecordRow -> a.rec.id == b.rec.id && a.rec.postingNumber == b.rec.postingNumber
                    else -> false
                }
            }
            override fun areContentsTheSame(oldPos: Int, newPos: Int) = oldItems[oldPos] == newItems[newPos]
        })
        items.clear()
        items.addAll(newItems)
        diff.dispatchUpdatesTo(this)
    }

    override fun getItemCount(): Int = items.size

    override fun getItemViewType(position: Int): Int = when (items[position]) {
        is Item.PkgItem -> TYPE_PKG
        is Item.RecordHeader -> TYPE_REC_HEADER
        is Item.RecordRow -> TYPE_REC_ROW
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
        val inflater = LayoutInflater.from(parent.context)
        return when (viewType) {
            TYPE_PKG -> PkgViewHolder(inflater.inflate(R.layout.item_package, parent, false))
            TYPE_REC_HEADER -> RecordHeaderViewHolder(inflater.inflate(R.layout.item_record_header, parent, false))
            else -> RecordRowViewHolder(inflater.inflate(R.layout.item_record, parent, false))
        }
    }

    override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) {
        when (val item = items[position]) {
            is Item.PkgItem -> (holder as PkgViewHolder).bind(item.pkg)
            is Item.RecordHeader -> (holder as RecordHeaderViewHolder).bind(item)
            is Item.RecordRow -> (holder as RecordRowViewHolder).bind(item.rec)
        }
    }

    // ── 订单卡片 ──
    inner class PkgViewHolder(view: View) : RecyclerView.ViewHolder(view) {
        private val storeName: TextView = view.findViewById(R.id.storeName)
        private val postingNumber: TextView = view.findViewById(R.id.postingNumber)
        private val opTag: TextView = view.findViewById(R.id.opTag)
        private val copyPosting: TextView = view.findViewById(R.id.copyPosting)
        private val tagsText: TextView = view.findViewById(R.id.tagsText)
        private val noteText: TextView = view.findViewById(R.id.noteText)
        private val timeContainer: LinearLayout = view.findViewById(R.id.timeContainer)
        private val prodContainer: LinearLayout = view.findViewById(R.id.prodContainer)
        private val purchaseTitle: TextView = view.findViewById(R.id.purchaseTitle)
        private val purchaseContainer: LinearLayout = view.findViewById(R.id.purchaseContainer)
        private val profitText: TextView = view.findViewById(R.id.profitText)
        private val formulaText: TextView = view.findViewById(R.id.formulaText)
        private val actionArea: LinearLayout = view.findViewById(R.id.actionArea)

        private val context: Context = view.context
        private val inflater = LayoutInflater.from(context)

        fun bind(pkg: Pkg) {
            // 订单级信息
            storeName.text = pkg.storeName
            storeName.visibility = if (pkg.storeName.isNullOrBlank()) View.GONE else View.VISIBLE

            postingNumber.text = pkg.postingNumber
            postingNumber.visibility = if (pkg.postingNumber.isNullOrBlank()) View.GONE else View.VISIBLE

            bindOpTag(pkg)
            copyPosting.setOnClickListener {
                pkg.postingNumber?.let { callbacks.onCopy(it, "货件号") }
            }

            tagsText.text = pkg.tags?.joinToString(" · ")
            tagsText.visibility = if (pkg.tags.isNullOrEmpty()) View.GONE else View.VISIBLE

            noteText.text = "备注:${pkg.note}"
            noteText.visibility = if (pkg.note.isNullOrBlank()) View.GONE else View.VISIBLE

            bindTimes(pkg)

            // 产品行
            prodContainer.removeAllViews()
            val items = pkg.items
            if (!items.isNullOrEmpty()) {
                for (it in items) {
                    // SKU 上方显示本系统商品别名,未设置时明确提示(2026-12-20)
                    val aliasTitle = "别名:" + (it.customAlias?.takeIf { a -> a.isNotBlank() } ?: "未设置")
                    prodContainer.addView(buildProductRow(it.picUrl, aliasTitle, it.sku, it.offerId, it.price, it.quantity))
                }
            } else {
                val empty = TextView(context).apply {
                    text = "—"
                    setTextColor(Color.parseColor(COLOR_MUTE))
                    textSize = 11f
                }
                prodContainer.addView(empty)
            }

            // 采购行
            purchaseContainer.removeAllViews()
            val links = pkg.purchaseLinks
            purchaseTitle.visibility = if (links.isNullOrEmpty()) View.GONE else View.VISIBLE
            if (!links.isNullOrEmpty()) {
                for (l in links) purchaseContainer.addView(buildPurchaseRow(l))
            }

            // 利润
            bindProfit(pkg)

            // 操作区
            bindActions(pkg)
        }

        /** 时间区(2026-10-15 重新排版):下单/最迟交运分行走,剩发单独成行;
         *  2026-11:追加本地处理时间(入库/打单/交运,有值才显示);
         *  剩发 <24小时 或 已超时时整行红色加粗高亮(超时浅红底,紧急浅橙底) */
        private fun bindTimes(pkg: Pkg) {
            timeContainer.removeAllViews()
            addTimeRow(timeContainer, "下单", fmtTimeWithWeekday(pkg.inProcessAt))
            if (!pkg.stockedAt.isNullOrBlank()) {
                addTimeRow(timeContainer, "入库", fmtTimeWithWeekday(pkg.stockedAt))
            }
            if (!pkg.lastDeliveryAt.isNullOrBlank()) {
                addTimeRow(timeContainer, "最迟交运", fmtTimeWithWeekday(pkg.lastDeliveryAt))
                val remain = remainInfo(pkg.lastDeliveryAt)
                if (remain != null) addRemainRow(timeContainer, remain)
            }
            // 打单时间:历史已交运数据 waybill_printed_at 已回填到 dispatched_at(两值相等),不再重复展示
            val printed = pkg.waybillPrintedAt
            if (!printed.isNullOrBlank() && (pkg.dispatchedAt.isNullOrBlank() || printed != pkg.dispatchedAt)) {
                addTimeRow(timeContainer, "打单", fmtTimeWithWeekday(printed))
            }
            if (pkg.isShipped || !pkg.dispatchedAt.isNullOrBlank() || !pkg.waybillPrintedAt.isNullOrBlank()) {
                addTimeRow(timeContainer, "交运", fmtTimeWithWeekday(pkg.dispatchedAt ?: pkg.waybillPrintedAt ?: pkg.shippedAt))
            }
        }

        private fun addTimeRow(container: LinearLayout, key: String, value: CharSequence) {
            val row = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            val k = TextView(context).apply {
                text = key
                setTextColor(Color.parseColor(COLOR_MUTE))
                textSize = 11f
            }
            val v = TextView(context).apply {
                text = value
                setTextColor(Color.parseColor(COLOR_TEXT))
                textSize = 11f
            }
            row.addView(k, LinearLayout.LayoutParams(88.dp2px(context), ViewGroup.LayoutParams.WRAP_CONTENT))
            row.addView(v, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
            container.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }

        private fun addRemainRow(container: LinearLayout, remain: RemainInfo) {
            val urgentColor = Color.parseColor(if (remain.urgent) COLOR_ERR else COLOR_WARN)
            val row = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(10.dp2px(context), 4.dp2px(context), 10.dp2px(context), 4.dp2px(context))
                setRoundedBg(Color.parseColor(if (remain.overdue) "#ffece8" else "#fff7e6"), 6f)
            }
            val k = TextView(context).apply {
                text = if (remain.overdue) "已超时" else "剩发"
                setTextColor(urgentColor)
                textSize = 11f
                typeface = Typeface.DEFAULT_BOLD
            }
            val v = TextView(context).apply {
                text = remain.text
                setTextColor(urgentColor)
                textSize = 11f
                typeface = Typeface.DEFAULT_BOLD
            }
            val kLp = LinearLayout.LayoutParams(88.dp2px(context), ViewGroup.LayoutParams.WRAP_CONTENT)
            kLp.topMargin = 4.dp2px(context)
            row.addView(k, kLp)
            val vLp = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            vLp.topMargin = 4.dp2px(context)
            row.addView(v, vLp)
            container.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }

        private fun bindOpTag(pkg: Pkg) {
            val label: String
            val color: String
            if (pkg.isReturned) {
                label = "已退货"; color = COLOR_ERR
            } else {
                when (pkg.operateStatus) {
                    "wait_process" -> { label = "待采购"; color = COLOR_WARN }
                    "wait_stock" -> { label = "待入库"; color = COLOR_PRIMARY }
                    "wait_stick" -> { label = "待打单"; color = COLOR_PRIMARY }
                    "wait_dispatch" -> { label = "待发运"; color = COLOR_PRIMARY }
                    "dispatching" -> { label = "交运中"; color = COLOR_PRIMARY }
                    "delivering" -> { label = "集运中"; color = COLOR_OK }
                    "signed" -> { label = "已签收"; color = COLOR_OK }
                    "settled" -> { label = "已成功"; color = COLOR_OK }
                    "cancelled" -> { label = "已取消"; color = COLOR_ERR }
                    else -> { label = pkg.operateStatus ?: "—"; color = COLOR_MUTE }
                }
            }
            opTag.text = label
            opTag.setTextColor(Color.parseColor(color))
            opTag.setRoundedBg(Color.parseColor(softBg(color)))
            opTag.visibility = View.VISIBLE
        }

        private fun bindProfit(pkg: Pkg) {
            val orderAmount = pkg.orderAmount
            val profit = pkg.profit
            val amountStr = orderAmount?.let { fmtMoney(it) } ?: "—"
            if (profit == null) {
                profitText.text = "订单金额 $amountStr · 利润:—(无计算数据)"
                formulaText.text = ""
                return
            }
            val p = profit.profit
            val estimated = profit.estimated != false
            val tag = if (estimated) "(估)" else "(实)"
            profitText.text = "订单金额 $amountStr · 利润$tag ${fmtMoney(p)}"
            formulaText.text = buildString {
                append("利润 = ")
                if (profit.cancelled == true) {
                    append("−采购 ${fmtMoney(pkg.totalPurchaseAmount)}（已取消）")
                } else if (profit.returned == true) {
                    append("−采购 ${fmtMoney(pkg.totalPurchaseAmount)}（已退货）")
                } else if (profit.estimated == false) {
                    append("打款 ${fmtMoney(profit.escrow)} − 采购 ${fmtMoney(pkg.totalPurchaseAmount)}")
                } else {
                    append("订单 ${fmtMoney(orderAmount)} − 佣金 ${fmtMoney(profit.commission)} − 配送 ${fmtMoney(profit.delivery)}")
                    if (profit.serviceFee != null && profit.serviceFee > 0) append(" − 电子服务费 ${fmtMoney(profit.serviceFee)}")
                    append(" − 采购 ${fmtMoney(pkg.totalPurchaseAmount)}")
                }
            }
        }

        private fun bindActions(pkg: Pkg) {
            actionArea.removeAllViews()

            // 搁置订单(2026-10-23):解除操作限制,允许入库/打单等,但点击时二次弹窗确认(用户确认后保持搁置)
            // 2026-11:必须采购后才可入库——仅待入库可入库;扫描打单仅待打单可称重打单(→待发运)
            // 2026-11-03:Ozon 已在后台流转到 awaiting_registration/awaiting_deliver 的订单,后端幂等返回已入库并推进本地
            val canShipPkg = pkg.operateStatus == "wait_stock" &&
                pkg.ozonStatus in setOf("awaiting_packaging", "awaiting_registration", "awaiting_deliver") &&
                pkg.id.isNotEmpty()
            val canShipCard = pkg.operateStatus == "wait_stick"
            val canReprint = pkg.operateStatus == "wait_dispatch" || pkg.operateStatus == "dispatching"
                || pkg.operateStatus == "delivering" || pkg.operateStatus == "signed"
                || pkg.operateStatus == "settled"
            val currentWeight = pkg.weightG?.let { fmtNum(it) }

            // 入库(Ozon 待打包确认货件;未到打单状态时显示)
            if (canShipPkg && !canShipCard) {
                actionArea.addView(
                    newButton("入库", Color.parseColor(COLOR_PRIMARY)) {
                        confirmIgnoredIfNeeded(pkg) { callbacks.onShipPackage(pkg) }
                    }
                )
            }

            // 待打单:录重量 + 称重打单 + 打印面单 + 面单(2026-10-16 修复:行内按钮改 WRAP_CONTENT,输入框不再被挤掉;预填已称重量)
            // 2026-10-22 新增"打印面单":称重打单时自动打印,此处用于重试/手动补打(走后端打印代理)
            if (canShipCard) {
                val refs = buildString {
                    append("Ozon后台 ")
                    append(pkg.ozonWeightG?.let { "${fmtNum(it)}g" } ?: "—")
                    append(" · 本系统 ")
                    append(pkg.systemWeightG?.let { "${fmtNum(it)}g" } ?: "—")
                }
                actionArea.addView(newSectionLabel(refs))

                val row = buildWeightRow()
                val weightInput = buildWeightInput("重量(g)", currentWeight)
                row.addView(weightInput, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
                row.addView(newRowButton("称重打单", Color.parseColor(COLOR_PRIMARY)) {
                    confirmIgnoredIfNeeded(pkg) {
                        val g = validateWeight(weightInput)
                        if (g != null) confirmTagsNoteIfNeeded(pkg) { callbacks.onSubmitShip(pkg, g) }
                    }
                })
                actionArea.addView(row)

                val printRow = buildWeightRow()
                printRow.addView(newRowButton("打印面单", Color.parseColor(COLOR_PRIMARY)) {
                    confirmIgnoredIfNeeded(pkg) { callbacks.onPrintLabel(pkg) }
                })
                // 无纸预览(2026-10-26):服务端渲染 → 打印组件出预览图,显示实际出纸版式
                printRow.addView(newRowButton("预览", Color.parseColor("#165dff")) {
                    callbacks.onPreviewLabel(pkg)
                })
                // 面单仅查看,无需二次确认
                printRow.addView(newRowButton("面单", Color.parseColor("#4e5969")) {
                    callbacks.onOpenLabel(pkg)
                })
                actionArea.addView(printRow)
            }

            // 待发运及之后:称重 + 更正重量 + 补打面单 + 面单(待打单之后均可重新打印)
            if (canReprint) {
                val weighed = currentWeight?.let { "称重 ${it}g" } ?: "称重 —"
                actionArea.addView(newSectionLabel(weighed))

                val row = buildWeightRow()
                val weightInput = buildWeightInput("更正重量(g)", currentWeight)
                row.addView(weightInput, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
                row.addView(newRowButton("更正", Color.parseColor("#4e5969")) {
                    confirmIgnoredIfNeeded(pkg) {
                        val g = validateWeight(weightInput)
                        if (g != null) callbacks.onCorrectWeight(pkg, g)
                    }
                })
                actionArea.addView(row)

                val printRow = buildWeightRow()
                printRow.addView(newRowButton("打印面单", Color.parseColor(COLOR_PRIMARY)) {
                    confirmIgnoredIfNeeded(pkg) { callbacks.onPrintLabel(pkg) }
                })
                // 无纸预览(2026-10-26):服务端渲染 → 打印组件出预览图,显示实际出纸版式
                printRow.addView(newRowButton("预览", Color.parseColor("#165dff")) {
                    callbacks.onPreviewLabel(pkg)
                })
                // 面单仅查看,无需二次确认
                printRow.addView(newRowButton("面单", Color.parseColor("#4e5969")) {
                    callbacks.onOpenLabel(pkg)
                })
                actionArea.addView(printRow)
            }

            // 仅入库需求的订单:可提前录入打单重量(2026-10-16 新增,保存重量不改变订单状态)
            if (canShipPkg && !canShipCard && !canReprint) {
                actionArea.addView(newSectionLabel("可提前录入发货重量"))
                val row = buildWeightRow()
                val weightInput = buildWeightInput("重量(g)", currentWeight)
                row.addView(weightInput, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
                row.addView(newRowButton("保存重量", Color.parseColor("#4e5969")) {
                    confirmIgnoredIfNeeded(pkg) {
                        val g = validateWeight(weightInput)
                        if (g != null) callbacks.onCorrectWeight(pkg, g)
                    }
                })
                actionArea.addView(row)
            }

            // 无可用操作：显示状态说明
            if (!canShipPkg && !canShipCard && !canReprint) {
                val reason = when {
                    pkg.isIgnored -> "已搁置"
                    pkg.operateStatus == "wait_process" -> "待处理(未采购)"
                    pkg.operateStatus == "cancelled" -> "订单已取消"
                    else -> pkg.operateStatus ?: "—"
                }
                actionArea.addView(newSectionLabel(reason))
            }

            // 拍照建包(2026-11-11):拍照上传货件包装照片,详情页可查看
            val photoCount = pkg.photos?.size ?: 0
            val photoRow = buildWeightRow()
            photoRow.addView(newRowButton(
                if (photoCount > 0) "拍照建包 · 已拍${photoCount}张" else "拍照建包",
                Color.parseColor("#6d28d9")
            ) {
                callbacks.onTakeShipPhoto(pkg)
            })
            actionArea.addView(photoRow)
        }

        /**
         * 搁置订单二次确认(2026-10-23):订单处于已搁置状态时,业务操作前弹窗提示;
         * 用户选择"确认操作"才执行 action。保持搁置标记,后续每次操作仍会确认。
         */
        private fun confirmIgnoredIfNeeded(pkg: Pkg, action: () -> Unit) {
            if (!pkg.isIgnored) {
                action()
                return
            }
            AlertDialog.Builder(itemView.context)
                .setTitle("搁置订单操作确认")
                .setMessage("该订单当前为【已搁置】状态，确认继续操作吗？")
                .setPositiveButton("确认操作") { _, _ -> action() }
                .setNegativeButton("取消", null)
                .show()
        }

        /**
         * 标签/备注二次确认(2026-10-27):订单带标签或备注时,称重打单(自动打印面单)前弹窗提示,
         * 用户选择"确认打单"才执行 action,避免漏看拣货/打单备注。
         */
        private fun confirmTagsNoteIfNeeded(pkg: Pkg, action: () -> Unit) {
            val tags = pkg.tags?.filter { it.isNotBlank() }.orEmpty()
            val note = pkg.note?.trim().orEmpty()
            if (tags.isEmpty() && note.isEmpty()) {
                action()
                return
            }
            val lines = buildString {
                if (tags.isNotEmpty()) {
                    append("标签:").append(tags.joinToString(" · ")).append('\n')
                }
                if (note.isNotEmpty()) append("备注:").append(note)
            }
            AlertDialog.Builder(itemView.context)
                .setTitle("订单标签/备注提醒")
                .setMessage("货件 ${pkg.postingNumber}\n$lines\n\n确认称重打单并打印面单吗?")
                .setPositiveButton("确认打单") { _, _ -> action() }
                .setNegativeButton("取消", null)
                .show()
        }

        /** 重量输入框(数字,可预填已有重量) */
        private fun buildWeightInput(hint: String, preset: String?): EditText {
            return EditText(context).apply {
                this.hint = hint
                if (!preset.isNullOrBlank()) setText(preset)
                inputType = InputType.TYPE_CLASS_NUMBER
                textSize = 14f
                setPadding(12, 8, 12, 8)
                background = android.graphics.drawable.GradientDrawable().apply {
                    setColor(Color.parseColor("#f2f3f5"))
                    cornerRadius = 8f
                }
            }
        }

        /** 重量操作行(水平) */
        private fun buildWeightRow(): LinearLayout {
            return LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
        }

        /** 行内按钮(WRAP_CONTENT,避免把输入框挤出屏幕) */
        private fun newRowButton(text: String, color: Int, onClick: () -> Unit): Button {
            return Button(context).apply {
                this.text = text
                setTextColor(Color.WHITE)
                textSize = 13f
                isAllCaps = false
                setRoundedBg(color, 10f)
                val lp = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                )
                lp.leftMargin = 8
                setPadding(14, 10, 14, 10)
                layoutParams = lp
                setOnClickListener { onClick() }
            }
        }

        /** 校验重量输入:1~50000 正整数,非法时红字提示并返回 null */
        private fun validateWeight(input: EditText): Int? {
            val raw = input.text.toString().trim()
            val g = raw.toIntOrNull()
            if (raw.isEmpty() || g == null || g < 1 || g > 50000) {
                input.error = "重量须为 1~50000 的整数"
                return null
            }
            return g
        }

        private fun buildProductRow(
            picUrl: String?, title: String?, sku: String?, offerId: String?,
            price: Double?, quantity: Double?
        ): View {
            val row = inflater.inflate(R.layout.item_product, prodContainer, false) as LinearLayout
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
            titleTv.text = title ?: "—"
            skuTv.text = "SKU:${sku ?: "—"}"
            offerTv.text = "Offer ID:${offerId ?: "—"}"
            priceTv.text = buildString {
                append("单价 ").append(fmtMoney(price))
                append(" ×").append(fmtNum(quantity))
            }

            // 复制小图标(对齐 H5:SKU / Offer ID)
            copySku.visibility = if (sku.isNullOrBlank()) View.GONE else View.VISIBLE
            copySku.setOnClickListener { sku?.let { callbacks.onCopy(it, "SKU") } }
            copyOffer.visibility = if (offerId.isNullOrBlank()) View.GONE else View.VISIBLE
            copyOffer.setOnClickListener { offerId?.let { callbacks.onCopy(it, "Offer ID") } }

            return row
        }

        private fun buildPurchaseRow(l: PurchaseLink): View {
            val row = inflater.inflate(R.layout.item_purchase, purchaseContainer, false) as LinearLayout
            val platformTv: TextView = row.findViewById(R.id.purchasePlatform)
            val snTv: TextView = row.findViewById(R.id.purchaseSn)
            val copyTv: TextView = row.findViewById(R.id.copyPurchaseSn)
            val copyLogistics: TextView = row.findViewById(R.id.copyLogistics)
            val sellerTv: TextView = row.findViewById(R.id.purchaseSeller)
            val timeTv: TextView = row.findViewById(R.id.purchaseTime)
            val amountTv: TextView = row.findViewById(R.id.purchaseAmount)
            val logisticsTv: TextView = row.findViewById(R.id.purchaseLogistics)

            platformTv.text = platformLabel(l.platform)
            platformTv.visibility = if (l.platform.isNullOrBlank()) View.GONE else View.VISIBLE
            snTv.text = l.purchaseSn ?: "#${l.id}"
            copyTv.setOnClickListener {
                l.purchaseSn?.let { callbacks.onCopy(it, "采购订单号") }
            }

            val count = l.items?.sumOf {
                (it.number ?: it.num ?: 1.0)
            } ?: 0.0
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
            // 未同步显示浅灰占位,始终可见(2026-10-17)
            logisticsTv.visibility = View.VISIBLE
            logisticsTv.setTextColor(if (hasLogisticsNo) 0xFF86909C.toInt() else 0xFFC9CDD4.toInt())

            // 最新物流轨迹摘要(2026-10-17):有物流单号且存在最新轨迹时,在物流行下方展示一行
            val traceTv: TextView = row.findViewById(R.id.purchaseTrace)
            val traceDesc = l.lastTraceDesc?.trim()
            if (hasLogisticsNo && !traceDesc.isNullOrBlank()) {
                traceTv.text = "最新:$traceDesc"
                traceTv.visibility = View.VISIBLE
            } else {
                traceTv.visibility = View.GONE
            }

            // 复制快递单号(对齐 H5)
            copyLogistics.visibility = if (hasLogisticsNo) View.VISIBLE else View.GONE
            copyLogistics.setOnClickListener { l.poLogisticsNo?.let { callbacks.onCopy(it, "快递单号") } }

            // 采购超24h未发货 / 物流超24h未更新 高亮(2026-10-17,对齐 Web 待入库快速筛选)
            val unshippedAlert: TextView = row.findViewById(R.id.purchaseUnshippedAlert)
            val staleAlert: TextView = row.findViewById(R.id.logisticsStaleAlert)

            val unshippedHours = if (l.poStatus == "wait_pay" || l.poStatus == "wait_send") {
                hoursSince(parseIsoTime(l.poPayAt ?: l.poGmtCreate))
            } else 0L
            if (unshippedHours > 24) {
                unshippedAlert.text = "⚠ 采购下单 ${fmtDurationHours(unshippedHours)} 未发货"
                unshippedAlert.setRoundedBg(0xFFFFECE8.toInt(), 6f)
                unshippedAlert.visibility = View.VISIBLE
            } else {
                unshippedAlert.visibility = View.GONE
            }

            // 未揽收口径(2026-10-18):含揽收词或任意真实物流轨迹词即视为已揽收,排除;否则从发货/创建时间起算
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
                staleAlert.text = "🚚 物流 ${fmtDurationHours(staleHours)} 未揽收"
                staleAlert.setRoundedBg(0xFFFFF7E8.toInt(), 6f)
                staleAlert.visibility = View.VISIBLE
            } else {
                staleAlert.visibility = View.GONE
            }

            return row
        }

        private fun newButton(text: String, color: Int, onClick: () -> Unit): Button {
            return Button(context).apply {
                this.text = text
                setTextColor(Color.WHITE)
                textSize = 13f
                setRoundedBg(color, 10f)
                isAllCaps = false
                val lp = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                )
                lp.topMargin = 8
                setPadding(16, 10, 16, 10)
                layoutParams = lp
                setOnClickListener { onClick() }
            }
        }

        private fun newSectionLabel(text: String): TextView {
            return TextView(context).apply {
                this.text = text
                setTextColor(Color.parseColor(COLOR_MUTE))
                textSize = 11f
                val lp = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                )
                lp.topMargin = 6
                layoutParams = lp
            }
        }
    }

    // ── 记录区块头 ──
    inner class RecordHeaderViewHolder(view: View) : RecyclerView.ViewHolder(view) {
        private val tabToday: TextView = view.findViewById(R.id.tabToday)
        private val tabYesterday: TextView = view.findViewById(R.id.tabYesterday)
        private val btnRefresh: TextView = view.findViewById(R.id.btnRefreshRecords)

        fun bind(item: Item.RecordHeader) {
            bindTab(tabToday, "今日", item.countToday, item.tab == "today")
            bindTab(tabYesterday, "昨日", item.countYesterday, item.tab == "yesterday")
            tabToday.setOnClickListener {
                if (item.tab != "today") callbacks.onSwitchRecordTab("today")
            }
            tabYesterday.setOnClickListener {
                if (item.tab != "yesterday") callbacks.onSwitchRecordTab("yesterday")
            }
            btnRefresh.setOnClickListener { callbacks.onRefreshRecords() }
        }

        private fun bindTab(tv: TextView, label: String, count: Int, active: Boolean) {
            tv.text = if (count >= 0) "$label($count)" else label
            tv.setTextColor(if (active) Color.parseColor(COLOR_PRIMARY) else Color.parseColor(COLOR_MUTE))
            tv.typeface = if (active) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
        }
    }

    // ── 记录行 ──
    inner class RecordRowViewHolder(view: View) : RecyclerView.ViewHolder(view) {
        private val recStore: TextView = view.findViewById(R.id.recStore)
        private val recPosting: TextView = view.findViewById(R.id.recPosting)
        private val recMeta: TextView = view.findViewById(R.id.recMeta)
        private val recordImgWrap: FrameLayout = view.findViewById(R.id.recordImgWrap)
        private val recImg: ImageView = view.findViewById(R.id.recImg)
        private val recImgBadge: TextView = view.findViewById(R.id.recImgBadge)

        fun bind(rec: Pkg) {
            recStore.text = rec.storeName
            recStore.visibility = if (rec.storeName.isNullOrBlank()) View.GONE else View.VISIBLE
            recPosting.text = rec.postingNumber
            recPosting.visibility = if (rec.postingNumber.isNullOrBlank()) View.GONE else View.VISIBLE
            val meta = SpannableStringBuilder()
            rec.weightG?.let { meta.append(fmtNum(it)).append("g") }
            if (rec.weightG != null && !rec.inProcessAt.isNullOrBlank()) meta.append(" · ")
            if (!rec.inProcessAt.isNullOrBlank()) meta.append(fmtTimeWithWeekday(rec.inProcessAt))
            recMeta.text = meta
            recMeta.visibility = if (meta.isBlank()) View.GONE else View.VISIBLE

            bindRecordImage(rec)
        }

        /** 商品图（2026-10-16 改版）：左侧单独一张主图，多商品时右下角 +N 角标 */
        private fun bindRecordImage(rec: Pkg) {
            val urls = rec.items
                ?.mapNotNull { it.picUrl }
                ?.filter { it.isNotBlank() }
                ?.distinct() ?: emptyList()
            if (urls.isEmpty()) {
                recordImgWrap.visibility = View.GONE
                recImg.setImageDrawable(null)
                return
            }
            recordImgWrap.visibility = View.VISIBLE
            recImg.load(urls.first())
            if (urls.size > 1) {
                recImgBadge.visibility = View.VISIBLE
                recImgBadge.text = "+${urls.size - 1}"
            } else {
                recImgBadge.visibility = View.GONE
            }
        }
    }
}

// ── 展示辅助（与 H5 对齐的简化版） ──
private fun softBg(color: String): String = when (color) {
    COLOR_PRIMARY -> "#eef4ff"
    COLOR_WARN -> "#fff7e6"
    COLOR_OK -> "#e8ffea"
    COLOR_ERR -> "#ffece8"
    else -> "#f2f3f5"
}

fun fmtMoney(v: Double?): String {
    if (v == null) return "—"
    return String.format(Locale.US, "¥%.2f", v)
}

/** 数值格式化：整数显示为整数（如 123），小数显示原值（如 123.5） */
fun fmtNum(v: Double?): String {
    if (v == null) return "—"
    return if (v == Math.floor(v) && !v.isInfinite()) {
        v.toLong().toString()
    } else {
        v.toString()
    }
}

/** 时间格式化：YYYY-MM-DD HH:mm（与 H5/Web 展示口径一致）；无效值原样截断返回 */
// SimpleDateFormat 创建开销大且非线程安全：用 ThreadLocal 缓存，避免列表滚动时反复 new（卡顿优化）
private val ISO_UTC_FMT: ThreadLocal<SimpleDateFormat> = object : ThreadLocal<SimpleDateFormat>() {
    override fun initialValue(): SimpleDateFormat = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSX", Locale.US)
}
private val ISO_T_FMT: ThreadLocal<SimpleDateFormat> = object : ThreadLocal<SimpleDateFormat>() {
    // Ozon API 常见无毫秒格式:2026-10-20T09:00:00Z / +00:00（H5 用 new Date() 原生解析，Android 需兼容）
    override fun initialValue(): SimpleDateFormat = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ssX", Locale.US)
}
private val ISO_SEC_FMT: ThreadLocal<SimpleDateFormat> = object : ThreadLocal<SimpleDateFormat>() {
    override fun initialValue(): SimpleDateFormat = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US)
}
private val OUT_FMT: ThreadLocal<SimpleDateFormat> = object : ThreadLocal<SimpleDateFormat>() {
    override fun initialValue(): SimpleDateFormat = SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US)
}

/** 宽松解析 ISO 时间（依次尝试 带毫秒ISO → 无毫秒ISO → 空格分隔），返回毫秒时间戳；失败返回 null */
fun parseIsoTime(iso: String?): Long? {
    if (iso.isNullOrBlank()) return null
    val candidates = arrayOf<SimpleDateFormat>(ISO_UTC_FMT.get(), ISO_T_FMT.get(), ISO_SEC_FMT.get())
    for (fmt in candidates) {
        try {
            fmt.parse(iso)?.let { return it.time }
        } catch (_: Exception) {
            // 尝试下一种格式
        }
    }
    return null
}

/** ISO 时间距今小时数(向下取整,最小 0);解析失败返回 0 */
fun hoursSince(ms: Long?): Long {
    if (ms == null) return 0
    return ((System.currentTimeMillis() - ms) / 3600000).coerceAtLeast(0)
}

/** 小时数 → 可读时长(2026-10-17):27 → "1天3小时";48 → "2天";5 → "5小时" */
fun fmtDurationHours(h: Long): String {
    if (h <= 0) return "${h}小时"
    val days = h / 24
    val hours = h % 24
    return when {
        days > 0 && hours > 0 -> "${days}天${hours}小时"
        days > 0 -> "${days}天"
        else -> "${hours}小时"
    }
}

fun fmtTime(iso: String?): String {
    if (iso.isNullOrBlank()) return "—"
    val t = parseIsoTime(iso) ?: return iso.replace("T", " ").take(16)
    return OUT_FMT.get()!!.format(t) // ThreadLocal 必有初始值
}

/** ISO 时间 → 中文周几（如"周三"）；无效时间返回空串（与 H5 weekdayCN 同口径） */
fun weekdayCN(iso: String?): String {
    val t = parseIsoTime(iso) ?: return ""
    val weekday = Calendar.getInstance().apply { timeInMillis = t }.get(Calendar.DAY_OF_WEEK) - 1
    return "周" + "日一二三四五六"[weekday]
}

/** 时间 + 周几（H5 口径）：如 "2026-10-15 10:30（周四）"，周几部分浅灰色 */
fun fmtTimeWithWeekday(iso: String?): CharSequence {
    val base = fmtTime(iso)
    val wd = weekdayCN(iso)
    if (base == "—" || wd.isEmpty()) return base
    val suffix = "（$wd）"
    return SpannableString(base + suffix).apply {
        setSpan(
            ForegroundColorSpan(Color.parseColor(COLOR_MUTE)),
            base.length,
            base.length + suffix.length,
            Spannable.SPAN_EXCLUSIVE_EXCLUSIVE
        )
    }
}

/** 剩发状态:overdue=已超时, urgent=需醒目展示(超时 或 剩余不足24小时), text=倒计时文本 */
data class RemainInfo(val overdue: Boolean, val urgent: Boolean, val text: String)

private fun remainInfo(lastDeliveryAt: String?): RemainInfo? {
    if (lastDeliveryAt.isNullOrBlank()) return null
    val t = parseIsoTime(lastDeliveryAt) ?: return null
    val diff = t - System.currentTimeMillis()
    val overdue = diff < 0
    val abs = kotlin.math.abs(diff)
    val d = abs / 86400000L
    val h = (abs % 86400000L) / 3600000L
    val m = (abs % 3600000L) / 60000L
    val body = when {
        d > 0 -> "${d}天${h}小时"
        h > 0 -> "${h}小时${m}分"
        else -> "${m}分"
    }
    val text = if (overdue) "已超时$body" else "剩$body"
    return RemainInfo(overdue, overdue || diff < 86400000L, text)
}

private fun Int.dp2px(context: Context): Int {
    return (this * context.resources.displayMetrics.density + 0.5f).toInt()
}

fun platformLabel(p: String?): String = when (p) {
    "1688" -> "1688"
    "ali1688" -> "1688"
    "pdd" -> "拼多多"
    "yangkeduo" -> "拼多多"
    "taobao" -> "淘宝"
    "xianyu", "goofish" -> "咸鱼" // 2026-11-28:平台显示名统一为「咸鱼」
    "other" -> "手工(其他)"
    else -> p ?: "—"
}

/** 采购单发货状态中文(2026-10-28 采购卡第二行展示) */
fun poStatusLabel(s: String?): String = when (s) {
    "wait_pay" -> "待付款"
    "wait_send" -> "待发货"
    "shipped" -> "已发货"
    "part_shipped" -> "部分发货"
    "signed" -> "已签收"
    "finished" -> "已完成"
    "closed" -> "已关闭"
    else -> s ?: "—"
}