package com.yochylin.scanner

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.fragment.app.Fragment
import androidx.lifecycle.lifecycleScope
import coil.load
import com.yochylin.scanner.api.Api
import com.yochylin.scanner.api.optBoolean
import com.yochylin.scanner.api.optDouble
import com.yochylin.scanner.api.optInt
import com.yochylin.scanner.api.optLong
import com.yochylin.scanner.api.optString
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * 预采购(2026-11-16):提前采购、暂不绑定 Ozon 订单;到货后扫描快递单号签收。
 * 顶部 tab:全部/待收货/签收 + 新增预采购/扫描签收按钮;列表支持单笔签收。
 */
class PrePurchaseFragment : Fragment() {

    private lateinit var tabAll: TextView
    private lateinit var tabPending: TextView
    private lateinit var tabReceived: TextView
    private lateinit var tabUsed: TextView
    private lateinit var summaryTv: TextView
    private lateinit var scanQueryBar: TextView
    private lateinit var listScroll: ScrollView
    private lateinit var listContainer: LinearLayout

    private var currentTab = "all"
    private var scanMode = "receive" // receive=扫描签收 / query=扫描快递单号查询
    private var searchKeyword = ""
    private val rows = mutableListOf<Row>()

    private data class TraceNode(val acceptTime: String, val remark: String)
    private data class LinkedPackage(
        val packageNo: String,
        val postingNumber: String,
        val orderNumber: String,
        val operateStatus: String,
    )
    private data class Row(
        val id: Long,
        val platform: String,
        val purchaseSn: String,
        val logisticsCompany: String,
        val logisticsNo: String,
        val picUrl: String,
        val paymentAmount: Double,
        val receiveStatus: String,
        val receivedAt: String,
        val usedAt: String,
        val itemSummary: String,
        val trace: List<TraceNode>,
        val lastTraceAt: String,
        val lastTraceDesc: String,
        val linkedPackages: List<LinkedPackage>,
    )

    private val scanLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode == Activity.RESULT_OK) {
            val code = result.data?.getStringExtra("code") ?: ""
            if (code.isNotBlank()) {
                if (scanMode == "query") applyScanQuery(code) else searchAndReceive(code)
            }
        }
    }

    private val createLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode == Activity.RESULT_OK) loadList()
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View? {
        return inflater.inflate(R.layout.fragment_pre_purchase, container, false)
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        tabAll = view.findViewById(R.id.preTabAll)
        tabPending = view.findViewById(R.id.preTabPending)
        tabReceived = view.findViewById(R.id.preTabReceived)
        tabUsed = view.findViewById(R.id.preTabUsed)
        summaryTv = view.findViewById(R.id.preSummary)
        scanQueryBar = view.findViewById(R.id.preScanQueryBar)
        listScroll = view.findViewById(R.id.preListScroll)
        listContainer = view.findViewById(R.id.preList)

        tabAll.setOnClickListener { switchTab("all") }
        tabPending.setOnClickListener { switchTab("pending") }
        tabReceived.setOnClickListener { switchTab("received") }
        tabUsed.setOnClickListener { switchTab("used") }
        view.findViewById<TextView>(R.id.preCreateBtn).setOnClickListener { openCreate() }
        view.findViewById<TextView>(R.id.preScanQueryBtn).setOnClickListener { startScanQuery() }
        view.findViewById<TextView>(R.id.preScanReceiveBtn).setOnClickListener { startScanReceive() }
        scanQueryBar.setOnClickListener { clearScanQuery() }

        updateTabStyle()
        loadList()
    }

    private fun switchTab(tab: String) {
        if (currentTab == tab && searchKeyword.isBlank()) return
        currentTab = tab
        searchKeyword = ""
        scanQueryBar.visibility = View.GONE
        updateTabStyle()
        loadList()
    }

    /** 扫描快递单号查询(2026-12):查询所有状态,结果在当前列表展示 */
    private fun applyScanQuery(code: String) {
        searchKeyword = code.trim()
        currentTab = "all"
        updateTabStyle()
        loadList()
    }

    private fun clearScanQuery() {
        if (searchKeyword.isBlank()) return
        searchKeyword = ""
        scanQueryBar.visibility = View.GONE
        loadList()
    }

    private fun updateTabStyle() {
        // 与订单处理页 Tab 保持同一套样式:选中蓝底白字,未选中白底灰字
        for ((tv, key) in listOf(
            tabAll to "all",
            tabPending to "pending",
            tabReceived to "received",
            tabUsed to "used",
        )) {
            val active = currentTab == key
            tv.setTextColor(Color.parseColor(if (active) "#ffffff" else "#4e5969"))
            tv.setTypeface(null, Typeface.NORMAL)
            tv.setPadding(dp(14), dp(7), dp(14), dp(7))
            tv.setBackgroundResource(if (active) R.drawable.tab_active_bg else R.drawable.tab_normal_bg)
        }
    }

    private fun loadList() {
        viewLifecycleOwner.lifecycleScope.launch {
            try {
                val params = mutableMapOf<String, Any?>(
                    "tab" to currentTab,
                    "page" to 1,
                    "pageSize" to 100,
                )
                if (searchKeyword.isNotBlank()) params["keyword"] = searchKeyword
                val data = Api.get("/admin/api/pre-purchase/list", params).asJsonObject
                val obj = data.getAsJsonObject("data") ?: data
                val items = obj.getAsJsonArray("items")
                rows.clear()
                if (items != null) {
                    for (el in items) {
                        val o = el.asJsonObject
                        val goods = o.getAsJsonArray("items")
                        val summary = StringBuilder()
                        var picUrl = ""
                        if (goods != null) {
                            for (g in goods) {
                                val go = g.asJsonObject
                                if (picUrl.isBlank()) {
                                    val u = go.optString("thumbUrl").ifBlank { go.optString("picUrl") }
                                    if (u.isNotBlank()) picUrl = u
                                }
                                val name = go.optString("goodsName").ifBlank { go.optString("title") }
                                val num = go.optDouble("number", go.optDouble("num", 1.0))
                                if (name.isNotBlank()) {
                                    if (summary.isNotEmpty()) summary.append(" / ")
                                    summary.append(name)
                                    if (num > 0) summary.append("×").append(num.toInt())
                                }
                            }
                        }
                        val trace = mutableListOf<TraceNode>()
                        o.getAsJsonArray("trace")?.forEach { tel ->
                            val to = tel.asJsonObject
                            trace.add(TraceNode(to.optString("acceptTime"), to.optString("remark")))
                        }
                        val linked = mutableListOf<LinkedPackage>()
                        o.getAsJsonArray("linkedPackages")?.forEach { lel ->
                            val lo = lel.asJsonObject
                            linked.add(
                                LinkedPackage(
                                    packageNo = lo.optString("packageNo"),
                                    postingNumber = lo.optString("postingNumber"),
                                    orderNumber = lo.optString("orderNumber"),
                                    operateStatus = lo.optString("operateStatus"),
                                )
                            )
                        }
                        rows.add(
                            Row(
                                id = o.optLong("id"),
                                platform = o.optString("platform"),
                                purchaseSn = o.optString("purchaseSn"),
                                logisticsCompany = o.optString("logisticsCompany"),
                                logisticsNo = o.optString("logisticsNo"),
                                picUrl = picUrl,
                                paymentAmount = o.optDouble("paymentAmount"),
                                receiveStatus = o.optString("receiveStatus"),
                                receivedAt = o.optString("receivedAt"),
                                usedAt = o.optString("usedAt"),
                                itemSummary = summary.toString(),
                                trace = trace,
                                lastTraceAt = o.optString("lastTraceAt"),
                                lastTraceDesc = o.optString("lastTraceDesc"),
                                linkedPackages = linked,
                            )
                        )
                    }
                }
                val counts = obj.getAsJsonObject("counts")
                val all = counts?.optInt("all") ?: rows.size
                val pending = counts?.optInt("pending") ?: rows.count { it.receiveStatus == "pending" }
                val received = counts?.optInt("received") ?: rows.count { it.receiveStatus == "received" }
                val used = counts?.optInt("used") ?: rows.count { it.receiveStatus == "used" }
                if (searchKeyword.isNotBlank()) {
                    summaryTv.text = "扫描查询:$searchKeyword · 命中 ${rows.size} 笔"
                    scanQueryBar.text = "扫描查询:$searchKeyword(点击清除查询)"
                    scanQueryBar.visibility = View.VISIBLE
                } else {
                    summaryTv.text = "共 $all 笔 · 待收货 $pending · 已签收 $received · 已使用 $used"
                    scanQueryBar.visibility = View.GONE
                }
                renderList()
                if (searchKeyword.isNotBlank()) {
                    listScroll.post { listScroll.fullScroll(View.FOCUS_UP) }
                }
            } catch (e: Exception) {
                rows.clear()
                renderList()
                toast(e.message ?: "加载失败")
            }
        }
    }

    private fun renderList() {
        if (view == null) return
        listContainer.removeAllViews()
        if (rows.isEmpty()) {
            listContainer.addView(TextView(requireContext()).apply {
                text = when {
                    searchKeyword.isNotBlank() -> "未找到快递单号 $searchKeyword 的预采购"
                    currentTab == "pending" -> "暂无待收货预采购"
                    currentTab == "received" -> "暂无已签收预采购"
                    currentTab == "used" -> "暂无已使用预采购"
                    else -> "暂无预采购订单"
                }
                setTextColor(Color.parseColor("#a6abb3"))
                textSize = 13f
                gravity = android.view.Gravity.CENTER
                setPadding(0, dp(30), 0, dp(30))
            })
            return
        }
        for (row in rows) listContainer.addView(buildRow(row))
    }

    private fun buildRow(row: Row): View {
        val ctx = requireContext()
        val card = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14), dp(12), dp(14), dp(12))
            setBackgroundResource(R.drawable.bg_card)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(12) }
        }
        val head = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = android.view.Gravity.CENTER_VERTICAL
        }
        head.addView(TextView(ctx).apply {
            text = platformLabel(row.platform)
            setTextColor(Color.parseColor("#165dff"))
            textSize = 11f
            setBackgroundResource(R.drawable.bg_tag_blue)
            setPadding(dp(8), dp(3), dp(8), dp(3))
        })
        head.addView(TextView(ctx).apply {
            text = row.purchaseSn.ifBlank { "#${row.id}" }
            setTextColor(Color.parseColor("#1f2329"))
            textSize = 14f
            typeface = Typeface.MONOSPACE
            setTypeface(typeface, Typeface.BOLD)
            setPadding(dp(8), 0, 0, 0)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        })
        // 订单号复制(2026-12-01)
        if (row.purchaseSn.isNotBlank()) {
            head.addView(ImageView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(dp(16), dp(16)).apply { rightMargin = dp(6) }
                setImageResource(R.drawable.ic_copy)
                setOnClickListener { copyText(row.purchaseSn, "订单号") }
            })
        }
        head.addView(TextView(ctx).apply {
            val (label, fg, bg) = when (row.receiveStatus) {
                "received" -> Triple("已签收", "#0b7a2d", "#e8ffea")
                "used" -> Triple("已使用", "#4e5969", "#f2f3f5")
                else -> Triple("待收货", "#d97706", "#fff7e6")
            }
            text = label
            setTextColor(Color.parseColor(fg))
            textSize = 11f
            setRoundedBg(Color.parseColor(bg), 6f)
            setPadding(dp(8), dp(2), dp(8), dp(2))
        })
        card.addView(head)

        if (row.itemSummary.isNotBlank() || row.picUrl.isNotBlank()) {
            val goodsRow = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(0, dp(6), 0, 0)
            }
            val img = ImageView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(dp(40), dp(40))
                scaleType = ImageView.ScaleType.CENTER_CROP
                setBackgroundColor(Color.parseColor("#f2f3f5"))
            }
            if (row.picUrl.isNotBlank()) {
                img.load(if (row.picUrl.startsWith("/")) Api.BASE_URL + row.picUrl else row.picUrl)
            }
            goodsRow.addView(img)
            goodsRow.addView(TextView(ctx).apply {
                text = row.itemSummary
                setTextColor(Color.parseColor("#4e5969"))
                textSize = 12f
                maxLines = 2
                ellipsize = android.text.TextUtils.TruncateAt.END
                setPadding(dp(8), 0, 0, 0)
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            })
            card.addView(goodsRow)
        }
        val meta = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = android.view.Gravity.CENTER_VERTICAL
            setPadding(0, dp(4), 0, 0)
        }
        meta.addView(TextView(ctx).apply {
            text = "快递公司:${row.logisticsCompany.ifBlank { "—" }} · 快递单号:${row.logisticsNo.ifBlank { "—" }} · ${fmtMoney(row.paymentAmount)}"
            setTextColor(Color.parseColor("#86909c"))
            textSize = 11f
            maxLines = 2
            ellipsize = android.text.TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        })
        // 快递单号复制(2026-12-01)
        if (row.logisticsNo.isNotBlank()) {
            meta.addView(ImageView(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(dp(16), dp(16)).apply { rightMargin = dp(6) }
                setImageResource(R.drawable.ic_copy)
                setOnClickListener { copyText(row.logisticsNo, "快递单号") }
            })
        }
        if (row.receiveStatus == "pending") {
            // 更新物流(2026-11-25):签收左边,单行立即拉取轨迹+快递公司/单号
            meta.addView(TextView(ctx).apply {
                text = "更新物流"
                setTextColor(Color.parseColor("#165dff"))
                textSize = 12f
                setRoundedBg(Color.parseColor("#e8f3ff"), 8f)
                setPadding(dp(12), dp(5), dp(12), dp(5))
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { rightMargin = dp(6) }
                setOnClickListener { updateLogistics(row) }
            })
            meta.addView(TextView(ctx).apply {
                text = "签收"
                setTextColor(Color.WHITE)
                textSize = 12f
                setRoundedBg(Color.parseColor("#165dff"), 8f)
                setPadding(dp(14), dp(5), dp(14), dp(5))
                setOnClickListener { manualReceive(row) }
            })
        } else if (row.receiveStatus == "received") {
            // 签收后:可标记「已使用完」
            meta.addView(TextView(ctx).apply {
                text = "已使用完"
                setTextColor(Color.parseColor("#165dff"))
                textSize = 12f
                setRoundedBg(Color.parseColor("#eef4ff"), 8f)
                setPadding(dp(12), dp(5), dp(12), dp(5))
                setOnClickListener { markRowUsed(row) }
            })
        }
        card.addView(meta)

        // 签收/使用时间
        val timeLine = when {
            row.receiveStatus == "used" ->
                "签收:${row.receivedAt.takeIf { it.isNotBlank() }?.let { fmtTime(it) } ?: "—"} · 已使用:${row.usedAt.takeIf { it.isNotBlank() }?.let { fmtTime(it) } ?: "—"}"
            row.receivedAt.isNotBlank() -> "签收时间:${fmtTime(row.receivedAt)}"
            else -> ""
        }
        if (timeLine.isNotBlank()) {
            card.addView(TextView(ctx).apply {
                text = timeLine
                setTextColor(Color.parseColor("#86909c"))
                textSize = 11f
                setPadding(0, dp(4), 0, 0)
            })
        }

        // 已关联的 Ozon 包裹(2026-12):按平台采购单号反查采购关联
        if (row.linkedPackages.isNotEmpty()) {
            val linkedBox = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(dp(8), dp(6), dp(8), dp(6))
                setRoundedBg(Color.parseColor("#f7f8fa"), 8f)
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = dp(6) }
            }
            linkedBox.addView(TextView(ctx).apply {
                text = "已关联 Ozon 包裹 (${row.linkedPackages.size})"
                setTextColor(Color.parseColor("#165dff"))
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
            })
            for (pkg in row.linkedPackages) {
                val line = LinearLayout(ctx).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(0, dp(3), 0, 0)
                }
                line.addView(TextView(ctx).apply {
                    text = "${pkg.postingNumber.ifBlank { "—" }} · ${pkg.orderNumber.ifBlank { "—" }} · ${opStatusLabel(pkg.operateStatus)}"
                    setTextColor(Color.parseColor("#4e5969"))
                    textSize = 11f
                    typeface = Typeface.MONOSPACE
                    maxLines = 1
                    ellipsize = android.text.TextUtils.TruncateAt.END
                    layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                })
                if (pkg.postingNumber.isNotBlank()) {
                    line.addView(ImageView(ctx).apply {
                        layoutParams = LinearLayout.LayoutParams(dp(14), dp(14)).apply { leftMargin = dp(4) }
                        setImageResource(R.drawable.ic_copy)
                        setOnClickListener { copyText(pkg.postingNumber, "货件号") }
                    })
                }
                linkedBox.addView(line)
            }
            card.addView(linkedBox)
        }

        // 物流轨迹(2026-11-16):最新一条 + 展开全部
        if (row.lastTraceDesc.isNotBlank()) {
            card.addView(TextView(ctx).apply {
                text = "最新轨迹:${fmtTime(row.lastTraceAt)} ${row.lastTraceDesc}"
                setTextColor(Color.parseColor("#4e5969"))
                textSize = 11f
                maxLines = 2
                ellipsize = android.text.TextUtils.TruncateAt.END
                setPadding(0, dp(4), 0, 0)
            })
        } else {
            card.addView(TextView(ctx).apply {
                text = "暂无轨迹"
                setTextColor(Color.parseColor("#a6abb3"))
                textSize = 11f
                setPadding(0, dp(4), 0, 0)
            })
        }
        if (row.trace.isNotEmpty()) {
            val traceBox = LinearLayout(ctx).apply {
                orientation = LinearLayout.VERTICAL
                visibility = View.GONE
                setPadding(0, dp(4), 0, 0)
            }
            for (t in row.trace.take(30)) {
                traceBox.addView(TextView(ctx).apply {
                    text = "${fmtTime(t.acceptTime)}  ${t.remark}"
                    setTextColor(Color.parseColor("#86909c"))
                    textSize = 11f
                })
            }
            val toggle = TextView(ctx).apply {
                text = "展开轨迹(${row.trace.size})"
                setTextColor(Color.parseColor("#165dff"))
                textSize = 12f
                setPadding(0, dp(4), 0, 0)
                setOnClickListener {
                    val show = traceBox.visibility != View.VISIBLE
                    traceBox.visibility = if (show) View.VISIBLE else View.GONE
                    text = if (show) "收起轨迹" else "展开轨迹(${row.trace.size})"
                }
            }
            card.addView(toggle)
            card.addView(traceBox)
        }
        return card
    }

    private fun openCreate() {
        createLauncher.launch(Intent(requireContext(), PrePurchaseCreateActivity::class.java))
    }

    private fun startScanReceive() {
        scanMode = "receive"
        scanLauncher.launch(Intent(requireContext(), ScanActivity::class.java))
    }

    /** 扫描快递单号查询(只查询,不签收) */
    private fun startScanQuery() {
        scanMode = "query"
        scanLauncher.launch(Intent(requireContext(), ScanActivity::class.java))
    }

    /** 扫描后:按快递单号查 pending 预采购 → 二次确认签收 */
    private fun searchAndReceive(code: String) {
        viewLifecycleOwner.lifecycleScope.launch {
            try {
                val data = Api.post(
                    "/admin/api/pre-purchase/receive-by-code",
                    mapOf("logisticsNo" to code)
                ).asJsonObject
                val arr = data.getAsJsonArray("matches")
                if (arr == null || arr.size() == 0) {
                    toast("未匹配到待收货预采购:$code")
                    return@launch
                }
                val ids = mutableListOf<Long>()
                val desc = StringBuilder()
                for (el in arr) {
                    val o = el.asJsonObject
                    val id = o.optLong("id")
                    ids.add(id)
                    val sn = o.optString("purchaseSn")
                    val name = o.getAsJsonArray("items")?.firstOrNull()?.asJsonObject
                        ?.optString("goodsName") ?: ""
                    if (desc.isNotEmpty()) desc.append("\n")
                    desc.append(platformLabel(o.optString("platform"))).append(" ")
                        .append(sn.ifBlank { "#$id" })
                    if (name.isNotBlank()) desc.append(" · ").append(name)
                }
                requireContext().showStyledConfirmDialog(
                    title = "预采购确认签收",
                    message = "发现待收货预采购订单:\n$desc\n\n确认后标记为已签收,是否继续?",
                    confirmText = "确认签收",
                ) { confirmReceive(ids) }
            } catch (e: Exception) {
                toast(e.message ?: "查询失败")
            }
        }
    }

    private fun confirmReceive(ids: List<Long>) {
        viewLifecycleOwner.lifecycleScope.launch {
            try {
                Api.post(
                    "/admin/api/pre-purchase/receive",
                    mapOf("ids" to ids, "by" to "scan")
                )
                toast("已签收 ${ids.size} 笔预采购")
                loadList()
            } catch (e: Exception) {
                toast(e.message ?: "签收失败")
            }
        }
    }

    /** 签收后标记已使用完(2026-12):二次确认后置为 used */
    private fun markRowUsed(row: Row) {
        val desc = StringBuilder()
        desc.append(platformLabel(row.platform)).append(" ")
            .append(row.purchaseSn.ifBlank { "#${row.id}" })
        if (row.itemSummary.isNotBlank()) desc.append("\n商品:").append(row.itemSummary)
        desc.append("\n\n标记后该预采购状态变为「已使用」,是否继续?")
        requireContext().showStyledConfirmDialog(
            title = "标记预采购已使用完?",
            message = desc.toString(),
            confirmText = "已使用完",
        ) {
            viewLifecycleOwner.lifecycleScope.launch {
                try {
                    Api.post("/admin/api/pre-purchase/use", mapOf("ids" to listOf(row.id)))
                    toast("已标记使用")
                    loadList()
                } catch (e: Exception) {
                    toast(e.message ?: "标记失败")
                }
            }
        }
    }

    /** 手动签收(2026-11-28):先弹二次确认,避免误触直接签收 */
    private fun manualReceive(row: Row) {
        val desc = StringBuilder()
        desc.append(platformLabel(row.platform)).append(" ")
            .append(row.purchaseSn.ifBlank { "#${row.id}" })
        if (row.itemSummary.isNotBlank()) desc.append("\n商品:").append(row.itemSummary)
        desc.append("\n快递:")
            .append(listOf(row.logisticsCompany, row.logisticsNo).filter { it.isNotBlank() }.joinToString(" ").ifBlank { "—" })
        desc.append("\n金额:").append(fmtMoney(row.paymentAmount))
        requireContext().showStyledConfirmDialog(
            title = "预采购确认签收",
            message = "$desc\n\n确认后该预采购将标记为已签收,是否继续?",
            confirmText = "确认签收",
        ) { confirmReceive(listOf(row.id)) }
    }

    private var updatingId: Long? = null

    /** 单行更新物流:立即拉取该预采购的轨迹 + 快递公司/单号,完成后刷新列表 */
    private fun updateLogistics(row: Row) {
        if (updatingId != null) {
            toast("正在更新物流,请稍候…")
            return
        }
        updatingId = row.id
        toast("正在更新物流…")
        viewLifecycleOwner.lifecycleScope.launch {
            try {
                val data = Api.post(
                    "/admin/api/pre-purchase/sync-trace-row/${row.id}",
                    emptyMap<String, Any?>()
                ).asJsonObject
                val d = data.getAsJsonObject("data") ?: data
                if (d.optBoolean("updated", false)) {
                    val steps = d.optInt("steps", 0)
                    toast(if (steps > 0) "物流已更新($steps 条轨迹)" else "已更新快递公司/单号")
                } else {
                    toast(d.optString("message").ifBlank { "暂无物流信息(可能未发货或平台登录态失效)" })
                }
                loadList()
            } catch (e: Exception) {
                toast(e.message ?: "更新失败")
            } finally {
                updatingId = null
            }
        }
    }

    // ── 工具 ──
    private fun copyText(text: String, label: String) {
        if (text.isBlank()) return
        val clipboard = requireContext().getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText(label, text))
        toast("已复制$label")
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density + 0.5f).toInt()
    private fun toast(msg: String) {
        if (isAdded) android.widget.Toast.makeText(requireContext(), msg, android.widget.Toast.LENGTH_SHORT).show()
    }
    private fun platformLabel(p: String?): String = when (p) {
        "pdd", "yangkeduo" -> "拼多多"
        "ali1688", "1688" -> "1688"
        "taobao" -> "淘宝"
        "xianyu" -> "咸鱼"
        "other" -> "手工"
        else -> p ?: "—"
    }
    private fun opStatusLabel(s: String?): String = when (s) {
        "wait_process" -> "待处理"
        "wait_stock" -> "待入库"
        "wait_stick" -> "待打单"
        "wait_dispatch" -> "待发运"
        "dispatching" -> "交运中"
        "delivering" -> "集运中"
        "signed" -> "已签收"
        "settled" -> "已成功"
        "cancelled" -> "已取消"
        "returned" -> "已退货"
        else -> s?.takeIf { it.isNotBlank() } ?: "—"
    }
    private fun fmtMoney(v: Double): String = "¥" + String.format(java.util.Locale.US, "%.2f", v)
    private fun fmtTime(t: String?): String {
        if (t.isNullOrBlank()) return "—"
        return try {
            val d = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", java.util.Locale.US).parse(t.take(19))
            if (d != null) java.text.SimpleDateFormat("MM-dd HH:mm", java.util.Locale.getDefault()).format(d) else t
        } catch (_: Exception) { t }
    }
}
