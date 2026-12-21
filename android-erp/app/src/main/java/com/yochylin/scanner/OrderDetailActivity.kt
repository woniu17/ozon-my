package com.yochylin.scanner

import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.text.SpannableString
import android.text.SpannableStringBuilder
import android.text.TextUtils
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.text.style.RelativeSizeSpan
import android.text.style.StyleSpan
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.lifecycleScope
import coil.load
import java.net.URLEncoder
import com.yochylin.scanner.adapter.countdownText
import com.yochylin.scanner.adapter.fmtMoney
import com.yochylin.scanner.adapter.fmtNum
import com.yochylin.scanner.adapter.fmtTime
import com.yochylin.scanner.adapter.fmtDurationHours
import com.yochylin.scanner.adapter.fmtTimeWithWeekday
import com.yochylin.scanner.adapter.hoursSince
import com.yochylin.scanner.adapter.parseIsoTime
import com.yochylin.scanner.adapter.platformLabel
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.yochylin.scanner.api.Api
import com.yochylin.scanner.api.ApiException
import com.yochylin.scanner.api.optBoolean
import com.yochylin.scanner.api.optDouble
import java.util.Locale
import com.yochylin.scanner.api.optInt
import com.yochylin.scanner.api.optLong
import com.yochylin.scanner.api.optString
import com.yochylin.scanner.model.OrderDetail
import com.yochylin.scanner.model.Pkg
import com.yochylin.scanner.model.PurchaseHistory
import com.yochylin.scanner.model.PurchaseItem
import com.yochylin.scanner.model.PurchaseLink
import com.yochylin.scanner.model.SupplierProduct
import com.yochylin.scanner.model.Trace
import com.yochylin.scanner.model.packageCount
import com.yochylin.scanner.model.packagesDisplay
import com.yochylin.scanner.model.StockInfo
import com.yochylin.scanner.model.StockListResponse
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** 订单详情：展示 + 入库/提交发货/面单/采购/同步物流 */
class OrderDetailActivity : ComponentActivity() {

    private val COLOR_PRIMARY = "#165dff"
    private val COLOR_WARN = "#d97706"
    private val COLOR_OK = "#00b42a"
    private val COLOR_ERR = "#f53f3f"
    private val COLOR_MUTE = "#86909c"
    private val COLOR_TEXT = "#1f2329"

    private var packageId = ""
    private var pkg: Pkg? = null

    private lateinit var dStore: TextView
    private lateinit var dOpTag: TextView
    private lateinit var dPosting: TextView
    private lateinit var dCopyPosting: TextView
    private lateinit var dSplitBadge: TextView
    private lateinit var dCountdown: TextView
    private lateinit var dTags: TextView
    private lateinit var dProfitStrip: LinearLayout
    private lateinit var dInfoList: LinearLayout
    private lateinit var dSplitAnalysisCard: LinearLayout // OGL 拆包省钱分析(2026-11)
    private lateinit var dMoreToggle: TextView
    private lateinit var dMoreInfo: LinearLayout
    private lateinit var dProdTitle: TextView
    private lateinit var dProdContainer: LinearLayout
    private lateinit var dPhotoCard: LinearLayout  // 包装照片卡片(2026-11-11,拍照建包)
    private lateinit var dPhotoContainer: LinearLayout
    private lateinit var dPoTitle: TextView
    private lateinit var dPoContainer: LinearLayout
    private lateinit var dSupplierSourceContainer: LinearLayout
    private lateinit var dHistoryContainer: LinearLayout
    private lateinit var dTraceCard: LinearLayout
    private lateinit var dTraceTitle: TextView
    private lateinit var dTraceContainer: LinearLayout
    private lateinit var dTraceToggle: TextView
    private lateinit var dOpLogCard: LinearLayout
    private lateinit var dOpLogTitle: TextView
    private lateinit var dOpLogContainer: LinearLayout
    private lateinit var dActionBar: LinearLayout

    private var infoOpen = false
    private val traceOpenGroups = HashSet<String>()
    private var traces: List<Trace> = emptyList()
    private var links: List<PurchaseLink> = emptyList()

    // 订单商品库存(2026-10-17):key=offerId,详情页展示 + 一键设0/设20
    private val stockMap = HashMap<String, StockInfo>()
    private var stockLoaded = false
    private var currentItems: List<com.yochylin.scanner.model.PkgItem> = emptyList()

    // 订单生成时跟卖快照(2026-10-27):sku → 下单后最近一次快照(新订单同步时后台异步采集)
    private val pwSnapMap = HashMap<String, JsonObject>()

    /** 采购流程结果回调：返回后刷新详情（新增/删除采购、改物流、入库等） */
    private val purchaseLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        markChanged()
        loadDetail()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Session.init(this)
        if (!Session.isLoggedIn) {
            goLogin()
            return
        }

        setContentView(R.layout.activity_order_detail)

        dStore = findViewById(R.id.dStore)
        dOpTag = findViewById(R.id.dOpTag)
        dPosting = findViewById(R.id.dPosting)
        dCopyPosting = findViewById(R.id.dCopyPosting)
        dSplitBadge = findViewById(R.id.dSplitBadge)
        dCountdown = findViewById(R.id.dCountdown)
        dTags = findViewById(R.id.dTags)
        dProfitStrip = findViewById(R.id.dProfitStrip)
        dInfoList = findViewById(R.id.dInfoList)
        dSplitAnalysisCard = findViewById(R.id.dSplitAnalysisCard)
        dMoreToggle = findViewById(R.id.dMoreToggle)
        dMoreInfo = findViewById(R.id.dMoreInfo)
        dProdTitle = findViewById(R.id.dProdTitle)
        dProdContainer = findViewById(R.id.dProdContainer)
        dPhotoCard = findViewById(R.id.dPhotoCard)
        dPhotoContainer = findViewById(R.id.dPhotoContainer)
        dPoTitle = findViewById(R.id.dPoTitle)
        dPoContainer = findViewById(R.id.dPoContainer)
        dSupplierSourceContainer = findViewById(R.id.dSupplierSourceContainer)
        dHistoryContainer = findViewById(R.id.dHistoryContainer)
        dTraceCard = findViewById(R.id.dTraceCard)
        dTraceTitle = findViewById(R.id.dTraceTitle)
        dTraceContainer = findViewById(R.id.dTraceContainer)
        dTraceToggle = findViewById(R.id.dTraceToggle)
        dOpLogCard = findViewById(R.id.dOpLogCard)
        dOpLogTitle = findViewById(R.id.dOpLogTitle)
        dOpLogContainer = findViewById(R.id.dOpLogContainer)
        dActionBar = findViewById(R.id.dActionBar)

        packageId = intent.getStringExtra("packageId") ?: ""
        if (packageId.isBlank()) {
            toast("缺少包裹 ID")
            finish()
            return
        }

        findViewById<TextView>(R.id.detailBackBtn).setOnClickListener { finish() }
        findViewById<TextView>(R.id.detailRefreshBtn).setOnClickListener { loadDetail() }
        findViewById<TextView>(R.id.detailSchemeDiagBtn).setOnClickListener { showSchemeDiag() }
        dMoreToggle.setOnClickListener {
            infoOpen = !infoOpen
            renderMoreInfo()
        }
        dTraceToggle.setOnClickListener {
            // 全部展开/收起：按当前快递单号分组，一次性展开所有组或全部收起
            val groupKeys = traces.groupBy { it.logisticsNo ?: "" }.keys
            if (groupKeys.isNotEmpty() && traceOpenGroups.containsAll(groupKeys)) {
                traceOpenGroups.clear()
            } else {
                traceOpenGroups.addAll(groupKeys)
            }
            renderTraces()
        }

        loadDetail()
    }

    // ── 数据加载 ──
    private fun loadDetail() {
        lifecycleScope.launch {
            try {
                val data = Api.get("/admin/api/order-process/detail/$packageId")
                val detail = Api.parse<OrderDetail>(data)
                pkg = detail.`package`
                links = detail.purchaseLinks ?: emptyList()
                traces = detail.traces ?: emptyList()
                currentItems = detail.items ?: detail.`package`?.items ?: emptyList()
                render(detail)
                renderSupplierSources(detail.supplierProducts) // 货源商品(2026-11-28):未采购订单展示
                loadStocks() // 库存独立接口,异步加载不阻塞详情
                loadPriceWatchSnapshots() // 订单跟卖快照异步加载,不阻塞详情
                loadPurchaseHistory() // 最近采购参考(2026-10-28),未采购订单展示同商品历史采购单
                loadOpLogs() // 订单操作记录时间线(2026-11),异步加载不阻塞详情
            } catch (e: Exception) {
                if (e is ApiException && e.code == 401) {
                    toast("登录已过期,请重新登录")
                    goLogin()
                } else {
                    toast(e.message ?: "加载失败")
                }
            }
        }
    }

    /** 加载订单商品库存(2026-10-17):成功后刷新商品区库存行 */
    private suspend fun loadStocks() {
        if (pkg == null) return
        try {
            val data = Api.get("/admin/api/order-process/detail/$packageId/stock")
            val resp = Api.parse<StockListResponse>(data)
            stockMap.clear()
            for (s in resp.stocks) {
                if (!s.offerId.isNullOrBlank()) stockMap[s.offerId] = s
            }
            stockLoaded = true
            renderItems(currentItems)
        } catch (e: Exception) {
            // 库存加载失败静默(店铺未配置/网络),商品区库存行显示 "—"
            stockLoaded = true
        }
    }

    /** 加载订单商品跟卖快照(2026-10-27):查询"下单后最近一次快照",成功后重渲染商品区 */
    private suspend fun loadPriceWatchSnapshots() {
        val skus: List<String> = currentItems.mapNotNull { it.sku?.trim() }.distinct()
        if (skus.isEmpty()) return
        val after = pkg?.inProcessAt
        try {
            val resp = Api.post(
                "/admin/api/price-watch/order-snapshots",
                mapOf("items" to skus.map { sku -> mapOf("sku" to sku, "after" to after) })
            )
            // Api.post 已解包 envelope,返回体即 { map: {...} },勿再取 data 层(2026-10-28 修复:原多取一层导致快照永不显示)
            val mapEl = resp.asJsonObject.get("map")?.asJsonObject
            pwSnapMap.clear()
            if (mapEl != null) {
                for (sku in skus) {
                    val el = mapEl.get(sku)
                    if (el != null && el.isJsonObject) pwSnapMap[sku] = el.asJsonObject
                }
            }
            renderItems(currentItems)
        } catch (e: Exception) {
            // 快照查询失败静默,不影响订单详情
        }
    }

    /** 加载最近采购参考(2026-10-28):未采购订单展示同商品(offer_id)最近5条历史采购单 */
    private suspend fun loadPurchaseHistory() {
        try {
            val data = Api.get("/admin/api/order-process/purchase-history/$packageId")
            val history = if (data.isJsonArray) {
                data.asJsonArray.mapNotNull { el ->
                    if (!el.isJsonObject) return@mapNotNull null
                    val o = el.asJsonObject
                    val items = if (o.has("items") && o.get("items").isJsonArray) {
                        o.getAsJsonArray("items").mapNotNull { ie ->
                            if (!ie.isJsonObject) return@mapNotNull null
                            val it = ie.asJsonObject
                            fun str(k: String) = if (it.has(k) && !it.get(k).isJsonNull) it.get(k).asString else null
                            fun num(k: String) = if (it.has(k) && !it.get(k).isJsonNull) it.get(k).asDouble else null
                            PurchaseItem(
                                thumbUrl = str("thumbUrl"),
                                picUrl = str("picUrl"),
                                goodsName = str("goodsName"),
                                title = str("title"),
                                spec = str("spec"),
                                price = num("price"),
                                number = num("number"),
                                num = num("num"),
                            )
                        }
                    } else {
                        emptyList()
                    }
                    PurchaseHistory(
                        id = o.optLong("id"),
                        platform = o.optString("platform").ifBlank { null },
                        purchaseSn = o.optString("purchaseSn").ifBlank { null },
                        sellerName = o.optString("sellerName").ifBlank { null },
                        buyerAccount = o.optString("buyerAccount").ifBlank { null },
                        paymentAmount = if (o.has("paymentAmount") && !o.get("paymentAmount").isJsonNull) o.optDouble("paymentAmount") else null,
                        goodsAmount = if (o.has("goodsAmount") && !o.get("goodsAmount").isJsonNull) o.optDouble("goodsAmount") else null,
                        poStatus = o.optString("poStatus").ifBlank { null },
                        payAt = o.optString("payAt").ifBlank { null },
                        gmtCreate = o.optString("gmtCreate").ifBlank { null },
                        items = items,
                    )
                }
            } else {
                emptyList()
            }
            renderPurchaseHistory(history)
        } catch (e: Exception) {
            // 历史参考失败不影响订单详情主流程
            renderPurchaseHistory(emptyList())
        }
    }

    /** 渲染货源商品卡(2026-11-28):未采购订单展示已维护货源(1688/拼多多/淘宝/咸鱼),供录采购参考 */
    private fun renderSupplierSources(list: List<SupplierProduct>?) {
        dSupplierSourceContainer.removeAllViews()
        if (links.isNotEmpty() || list.isNullOrEmpty()) {
            dSupplierSourceContainer.visibility = View.GONE
            return
        }
        dSupplierSourceContainer.visibility = View.VISIBLE
        dSupplierSourceContainer.background = GradientDrawable().apply {
            setColor(Color.parseColor("#eef4ff"))
            cornerRadius = dp(6).toFloat()
            setStroke(dp(1), Color.parseColor("#bedaff"))
        }
        dSupplierSourceContainer.setPadding(dp(10), dp(8), dp(10), dp(8))
        dSupplierSourceContainer.addView(TextView(this).apply {
            text = "货源商品 · 采购参考"
            setTextColor(Color.parseColor("#165dff"))
            textSize = 11f
            typeface = Typeface.DEFAULT_BOLD
        })
        for (sp in list.take(5)) dSupplierSourceContainer.addView(buildSupplierSourceRow(sp))
    }

    /** 单条货源商品:平台/主货源/商品ID(可复制/打开) + 图片、标题、规格、最近采购、供应商 */
    private fun buildSupplierSourceRow(sp: SupplierProduct): View {
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(6) }
            setPadding(dp(10), dp(8), dp(10), dp(8))
            background = GradientDrawable().apply {
                cornerRadius = dp(8).toFloat()
                setColor(Color.WHITE)
                setStroke(dp(1), Color.parseColor("#bedaff"))
            }
        }
        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val (fg, bg) = supplierPlatformColors(sp.platform)
        head.addView(TextView(this).apply {
            text = platformLabel(sp.platform)
            setTextColor(fg)
            textSize = 10f
            setRoundedBg(bg, 4f)
            setPadding(dp(6), dp(2), dp(6), dp(2))
        })
        if (sp.isPrimary == true) {
            head.addView(TextView(this).apply {
                text = "主货源"
                setTextColor(Color.parseColor("#0b7a2d"))
                textSize = 10f
                setRoundedBg(Color.parseColor("#e8ffea"), 4f)
                setPadding(dp(6), dp(2), dp(6), dp(2))
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { leftMargin = dp(4) }
            })
        }
        if (!sp.sourceItemId.isNullOrBlank()) {
            head.addView(TextView(this).apply {
                text = sp.sourceItemId
                setTextColor(Color.parseColor("#4e5969"))
                textSize = 10f
                typeface = Typeface.MONOSPACE
                setPadding(dp(8), 0, 0, 0)
                setOnClickListener { copyText(sp.sourceItemId!!, "货源商品ID") }
            })
        }
        head.addView(View(this), LinearLayout.LayoutParams(0, 1, 1f))
        if (!sp.sourceUrl.isNullOrBlank()) {
            head.addView(TextView(this).apply {
                text = "打开货源"
                setTextColor(Color.parseColor("#165dff"))
                textSize = 10f
                setRoundedBg(Color.parseColor("#e8f3ff"), 6f)
                setPadding(dp(10), dp(4), dp(10), dp(4))
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { leftMargin = dp(8) }
                setOnClickListener { openSourceProduct(sp) }
            })
        }
        card.addView(head)

        val body = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(6), 0, 0)
        }
        val img = ImageView(this).apply {
            layoutParams = LinearLayout.LayoutParams(dp(44), dp(44)).apply { rightMargin = dp(8) }
            scaleType = ImageView.ScaleType.CENTER_CROP
            setBackgroundColor(Color.parseColor("#f2f3f5"))
        }
        if (!sp.sourceImage.isNullOrBlank()) {
            val u = if (sp.sourceImage.startsWith("/")) Api.BASE_URL + sp.sourceImage else sp.sourceImage
            img.load(u)
        }
        if (!sp.sourceUrl.isNullOrBlank()) img.setOnClickListener { openSourceProduct(sp) }
        body.addView(img)
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        col.addView(TextView(this).apply {
            text = sp.title ?: "—"
            setTextColor(Color.parseColor("#1f2329"))
            textSize = 12f
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            if (!sp.sourceUrl.isNullOrBlank()) setOnClickListener { openSourceProduct(sp) }
        })
        if (!sp.sourceSpec.isNullOrBlank()) {
            col.addView(TextView(this).apply {
                text = sp.sourceSpec
                setTextColor(Color.parseColor("#86909c"))
                textSize = 10f
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.END
            })
        }
        val meta = buildString {
            append("最近采购 ").append(fmtMoney(sp.lastPrice))
            append(" · ").append(sp.purchaseCount ?: 0).append("次")
            if (!sp.lastPurchaseAt.isNullOrBlank()) append(" · ").append(fmtTime(sp.lastPurchaseAt))
            val ratio = sp.quantityRatio ?: 1.0
            if (ratio != 1.0) append(" · 配比 1:").append(fmtNum(ratio))
        }
        col.addView(TextView(this).apply {
            text = meta
            setTextColor(Color.parseColor("#4e5969"))
            textSize = 10f
            setPadding(0, dp(2), 0, 0)
        })
        // 2026-11-28: 货源商品卡只展示供应商,不再展示采购买家账号
        val seller = sp.sellerName?.takeIf { it.isNotBlank() }.orEmpty()
        if (seller.isNotBlank()) {
            col.addView(TextView(this).apply {
                text = seller
                setTextColor(Color.parseColor("#86909c"))
                textSize = 10f
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.END
            })
        }
        body.addView(col)
        card.addView(body)
        return card
    }

    private fun supplierPlatformColors(platform: String?): Pair<Int, Int> = when (platform) {
        "1688" -> Color.parseColor("#d97706") to Color.parseColor("#fff7e6")
        "yangkeduo" -> Color.parseColor("#e02e24") to Color.parseColor("#ffece8")
        "taobao" -> Color.parseColor("#ff5000") to Color.parseColor("#fff1e8")
        "xianyu" -> Color.parseColor("#b45309") to Color.parseColor("#fffbe6")
        else -> Color.parseColor("#165dff") to Color.parseColor("#eef4ff")
    }

    private fun openSourceUrl(url: String?) {
        if (url.isNullOrBlank()) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (e: Exception) {
            toast("无法打开货源链接")
        }
    }

    /** 打开货源商品(2026-11-28):优先用平台 deep link 拉起已安装 APP 的商品详情页,
     *  候选 scheme 依次尝试(能解析才拉起),全部失败回退浏览器打开货源链接。
     */
    private fun openSourceProduct(sp: SupplierProduct) {
        val platform = sp.platform?.lowercase()
        val itemId = sp.sourceItemId?.trim().orEmpty()
        // 拼多多(2026-11-27 实测 APP 8.33.1):pinduoduo:// 商品路径会被路由到首页,
        // 改用 https 商品页并显式指定包名,APP 内部直接渲染商品详情;失败再回退浏览器。
        if (platform in setOf("pdd", "yangkeduo", "拼多多") && itemId.isNotBlank()) {
            val goodsUrl = "https://mobile.yangkeduo.com/goods.html?goods_id=$itemId"
            val appIntent = Intent(Intent.ACTION_VIEW, Uri.parse(goodsUrl))
                .setPackage("com.xunmeng.pinduoduo")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (runCatching { startActivity(appIntent) }.isSuccess) return
            // 兜底优先用货源记录里的原链接(可能带分享参数),否则用拼好的商品页
            openSourceUrl(sp.sourceUrl?.takeIf { it.isNotBlank() } ?: goodsUrl)
            return
        }
        val (schemes, web) = sourceProductDeepLinks(sp.platform, sp.sourceItemId, sp.sourceUrl)
        for (scheme in schemes) {
            val appIntent = Intent(Intent.ACTION_VIEW, Uri.parse(scheme)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (packageManager.resolveActivity(appIntent, 0) != null) {
                if (runCatching { startActivity(appIntent) }.isSuccess) return
            }
        }
        if (!web.isNullOrBlank()) openSourceUrl(web) else toast("未找到可跳转的应用")
    }

    /**
     * 平台 → 商品详情候选 deep link 列表 + 浏览器兜底 URL(拼多多已在 openSourceProduct 单独处理)
     * - 1688: wireless1688 plugin 包装(与订单拉起同款) → https 换 scheme 两种写法
     * - 淘宝: dps:// (分享协议) → tbopen:// → taobao://item
     * - 咸鱼: fleamarket://item?id= (官方唤端格式)
     */
    private fun sourceProductDeepLinks(platform: String?, itemId: String?, webUrl: String?): Pair<List<String>, String?> {
        val id = itemId?.trim().orEmpty()
        val web = webUrl?.trim().orEmpty()
        if (id.isBlank()) return emptyList<String>() to web.ifBlank { null }
        return when (platform?.lowercase()) {
            "1688", "alibaba", "阿里巴巴" -> {
                val h5 = "https://detail.m.1688.com/offer/$id.html"
                listOf(
                    "wireless1688://ma.m.1688.com/plugin?url=" + Uri.encode(h5),
                    "wireless1688://detail.m.1688.com/offer/$id.html",
                    "wireless1688://detail.1688.com/offer/$id.html"
                ) to "https://detail.1688.com/offer/$id.html"
            }
            "taobao", "淘宝", "tmall", "天猫" -> {
                val itemUrl = "https://item.taobao.com/item.htm?id=$id"
                listOf(
                    "dps://p?url=" + Uri.encode(itemUrl),
                    "tbopen://m.taobao.com/tbopen/index.html?source=erp&h5Url=" + Uri.encode(itemUrl),
                    "taobao://item.taobao.com/item.htm?id=$id"
                ) to itemUrl
            }
            "xianyu", "咸鱼", "goofish" -> listOf(
                "fleamarket://item?id=$id",
                "fleamarket://2.taobao.com/onepiece?itemId=$id"
            ) to web.ifBlank { "https://www.goofish.com/item?id=$id" }
            else -> emptyList<String>() to web.ifBlank { null }
        }
    }

    /** 渲染最近采购参考卡片(2026-10-28):仅未录入采购时展示,对齐 Web 端黄色参考卡 */
    private fun renderPurchaseHistory(list: List<PurchaseHistory>) {
        dHistoryContainer.removeAllViews()
        if (list.isEmpty() || links.isNotEmpty()) {
            dHistoryContainer.visibility = View.GONE
            return
        }
        dHistoryContainer.visibility = View.VISIBLE
        dHistoryContainer.background = GradientDrawable().apply {
            setColor(Color.parseColor("#fffbe6"))
            cornerRadius = dp(6).toFloat()
            setStroke(dp(1), Color.parseColor("#ffe58f"))
        }
        dHistoryContainer.setPadding(dp(10), dp(8), dp(10), dp(8))

        dHistoryContainer.addView(TextView(this).apply {
            text = "最近采购参考 · 同商品历史采购(最多5条)"
            setTextColor(Color.parseColor("#874d00"))
            textSize = 11f
            typeface = Typeface.DEFAULT_BOLD
        })

        for (h in list) {
            dHistoryContainer.addView(buildHistoryRow(h))
        }
    }

    /** 最近采购参考卡(2026-10-28,2026-11 内容格式对齐采购信息卡):头部平台/单号 + 时间/卖家/金额 + 商品明细 + 打开APP */
    private fun buildHistoryRow(h: PurchaseHistory): View {
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(6) }
            setPadding(dp(10), dp(8), dp(10), dp(8))
            background = GradientDrawable().apply {
                cornerRadius = dp(8).toFloat()
                setColor(Color.parseColor("#ffffff"))
                setStroke(dp(1), Color.parseColor("#ffe58f"))
            }
        }

        // 头部:平台标签 + 单号(可复制) + 复制小图标 + 弹性占位 + 打开APP(右侧,与采购信息卡同构)
        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        head.addView(TextView(this).apply {
            text = platformLabel(h.platform)
            setTextColor(Color.parseColor("#7d4dd3"))
            textSize = 10f
            setRoundedBg(Color.parseColor("#f5efff"), 4f)
            setPadding(dp(6), dp(2), dp(6), dp(2))
        })
        head.addView(TextView(this).apply {
            text = h.purchaseSn ?: "#${h.id}"
            setTextColor(Color.parseColor("#1f2329"))
            textSize = 11f
            typeface = Typeface.MONOSPACE
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            maxWidth = dp(180)
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { leftMargin = dp(8) }
            setOnClickListener {
                if (!h.purchaseSn.isNullOrBlank()) copyText(h.purchaseSn!!, "采购单号")
            }
        })
        // 2026-11-13:历史采购订单号后加复制小图标
        if (!h.purchaseSn.isNullOrBlank()) {
            head.addView(ImageView(this).apply {
                layoutParams = LinearLayout.LayoutParams(dp(14), dp(14)).apply { leftMargin = dp(4) }
                setImageResource(R.drawable.ic_copy)
                setOnClickListener { copyText(h.purchaseSn!!, "采购单号") }
            })
        }
        // 弹性占位:把"打开APP"推到右侧
        head.addView(View(this), LinearLayout.LayoutParams(0, 1, 1f))
        head.addView(TextView(this).apply {
            text = "打开APP"
            setTextColor(Color.parseColor("#7d4dd3"))
            textSize = 10f
            setRoundedBg(Color.parseColor("#f5efff"), 6f)
            setPadding(dp(10), dp(4), dp(10), dp(4))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { leftMargin = dp(8) }
            visibility = if (h.purchaseSn.isNullOrBlank()) View.GONE else View.VISIBLE
            setOnClickListener { openPlatformApp(h.platform, h.purchaseSn) }
        })
        card.addView(head)

        // 采购时间 + 发货状态(与采购信息卡同构)
        val poTime = h.payAt ?: h.gmtCreate
        val time = TextView(this).apply {
            text = buildString {
                append("采购时间:").append(fmtTimeWithWeekday(poTime))
                if (!poTime.isNullOrBlank()) append("  ")
                append("发货状态:").append(poStatusLabel(h.poStatus))
            }
            setTextColor(Color.parseColor("#86909c"))
            textSize = 10f
            setPadding(0, dp(4), 0, 0)
        }
        time.visibility = if (poTime.isNullOrBlank() && h.poStatus.isNullOrBlank()) View.GONE else View.VISIBLE
        card.addView(time)

        // 采购卖家 + 采购买家(与采购信息卡同构)
        val seller = TextView(this).apply {
            text = buildString {
                append("采购卖家:").append(h.sellerName ?: "—")
                if (!h.buyerAccount.isNullOrBlank()) append("  采购买家:").append(h.buyerAccount)
            }
            setTextColor(Color.parseColor("#86909c"))
            textSize = 10f
            setPadding(0, dp(4), 0, 0)
        }
        seller.visibility = if (h.sellerName.isNullOrBlank() && h.buyerAccount.isNullOrBlank()) View.GONE else View.VISIBLE
        card.addView(seller)

        // 采购金额 + 采购数量(红色加粗,与采购信息卡同构)
        val count = h.items?.sumOf { (it.number ?: it.num ?: 1.0) } ?: 0.0
        val amount = TextView(this).apply {
            text = buildString {
                append("采购金额:").append(fmtMoney(h.paymentAmount))
                if (count > 0) append("  采购数量:×").append(fmtNum(count))
            }
            setTextColor(Color.parseColor("#cf1322"))
            textSize = 10f
            typeface = Typeface.DEFAULT_BOLD
            setPadding(0, dp(4), 0, 0)
        }
        amount.visibility = if (h.paymentAmount == null && count <= 0) View.GONE else View.VISIBLE
        card.addView(amount)

        // 商品明细(复用采购信息卡商品行)
        for (pi in h.items ?: emptyList()) {
            card.addView(buildPurchaseGoodsRow(pi))
        }

        return card
    }

    /** 一键设置库存(设0/设20):调 Ozon 更新后刷新库存行(2026-10-17),模态提示等待结果(2026-10-18 对齐入库效果,至少展示800ms) */
    private fun setItemStock(item: com.yochylin.scanner.model.PkgItem, stock: Int) {
        val offerId = item.offerId
        if (offerId.isNullOrBlank()) {
            toast("该商品无 Offer ID")
            return
        }
        runWithBlockingLoading("正在设置库存，请稍候…") {
            try {
                Api.post("/admin/api/order-process/detail/$packageId/stock", mapOf("offerId" to offerId, "sku" to (item.sku ?: ""), "stock" to stock))
                toast("已将 ${item.title ?: offerId} 库存设为 $stock")
                // 先本地立即更新库存数量并重渲染,保证页面马上显示新值;
                // 再拉服务端权威库存对账(Ozon 商品接口可能延迟,不能只依赖读回)(2026-10-23)
                val old = stockMap[offerId]
                stockMap[offerId] = StockInfo(
                    sku = item.sku,
                    offerId = offerId,
                    productId = old?.productId,
                    present = stock,
                    reserved = old?.reserved ?: 0,
                    total = stock + (old?.reserved ?: 0)
                )
                stockLoaded = true
                renderItems(currentItems)
                loadStocks()
            } catch (e: Exception) {
                if (e is ApiException && e.code == 401) {
                    toast("登录已过期,请重新登录")
                    goLogin()
                } else {
                    toast(e.message ?: "设置库存失败")
                }
            }
        }
    }

    /** 设置/清除本系统商品重量(2026-11):弹窗输入,留空或点「清除」=清除本系统重量,保存后刷新详情联动重量/利润 */
    private fun editSkuWeight(item: com.yochylin.scanner.model.PkgItem) {
        val sku = item.sku
        if (sku.isNullOrBlank()) {
            toast("该商品无 SKU,无法维护重量")
            return
        }
        val subtitle = "SKU $sku\n" + (item.ozonWeightG?.let { "Ozon 后台重量 ${fmtNum(it)}g" } ?: "无 Ozon 后台重量")
        showSingleInputEditDialog(
            title = "设置本系统重量",
            subtitle = subtitle,
            label = "重量(克)",
            hint = "留空清除",
            initialValue = item.customWeightG?.let { fmtNum(it) } ?: "",
            numeric = true,
            validate = { raw ->
                if (raw.isEmpty()) null
                else {
                    val g = raw.toDoubleOrNull()
                    if (g == null || g < 0) "重量必须为非负数字" else null
                }
            },
            onSave = { raw ->
                val g = if (raw.isEmpty()) null else raw.toDoubleOrNull()
                setSkuWeight(item, g)
            },
            onClear = { setSkuWeight(item, null) },
        )
    }

    private fun setSkuWeight(item: com.yochylin.scanner.model.PkgItem, weightG: Double?) {
        val sku = item.sku ?: return
        lifecycleScope.launch {
            try {
                Api.put(
                    "/admin/api/order-process/sku-weight/" + URLEncoder.encode(sku, "UTF-8"),
                    mapOf("weightG" to weightG)
                )
                item.customWeightG = weightG
                toast(if (weightG != null) "已设置 ${fmtNum(weightG)}g" else "已清除本系统重量")
                loadDetail() // 刷新包裹重量/利润/OGL 运费分析
            } catch (e: Exception) {
                if (e is ApiException && e.code == 401) {
                    toast("登录已过期,请重新登录")
                    goLogin()
                } else {
                    toast(e.message ?: "设置重量失败")
                }
            }
        }
    }

    /** 设置/清除本系统商品别名(2026-11-16):弹窗输入,留空或点「清除」=清除别名 */
    private fun editSkuAlias(item: com.yochylin.scanner.model.PkgItem) {
        val sku = item.sku
        if (sku.isNullOrBlank()) {
            toast("该商品无 SKU,无法维护别名")
            return
        }
        showSingleInputEditDialog(
            title = "设置商品别名",
            subtitle = "SKU $sku\n别名用于新订单通知与列表展示",
            label = "商品别名",
            hint = "留空清除",
            initialValue = item.customAlias ?: "",
            onSave = { raw -> setSkuAlias(item, raw.ifBlank { null }) },
            onClear = { setSkuAlias(item, null) },
        )
    }

    private fun setSkuAlias(item: com.yochylin.scanner.model.PkgItem, alias: String?) {
        val sku = item.sku ?: return
        lifecycleScope.launch {
            try {
                Api.put(
                    "/admin/api/order-process/sku-alias/" + URLEncoder.encode(sku, "UTF-8"),
                    mapOf("alias" to alias)
                )
                item.customAlias = alias
                toast(if (alias != null) "已设置别名「$alias」" else "已清除别名")
                loadDetail()
            } catch (e: Exception) {
                if (e is ApiException && e.code == 401) {
                    toast("登录已过期,请重新登录")
                    goLogin()
                } else {
                    toast(e.message ?: "设置别名失败")
                }
            }
        }
    }

    // ── 渲染 ──
    private fun render(detail: OrderDetail) {
        val p = detail.`package` ?: return
        pkg = p

        dStore.text = p.storeName
        dStore.visibility = if (p.storeName.isNullOrBlank()) View.GONE else View.VISIBLE

        val op = opTagInfo(p)
        dOpTag.text = if (p.isIgnored) "搁置 · ${op.first}" else op.first
        dOpTag.setTextColor(Color.parseColor(op.second))
        dOpTag.setRoundedBg(Color.parseColor(softBgOf(op.second)))

        dPosting.text = p.postingNumber
        dPosting.setTextColor(if (isQcPosting(p.postingNumber)) Color.parseColor("#d93026") else Color.parseColor(COLOR_TEXT))

        // 货件号复制(对齐 H5 订单详情)
        dCopyPosting.visibility = if (p.postingNumber.isNullOrBlank()) View.GONE else View.VISIBLE
        if (dCopyPosting.visibility == View.VISIBLE) {
            dCopyPosting.textSize = 11f
            dCopyPosting.setTextColor(Color.parseColor(COLOR_PRIMARY))
            dCopyPosting.setRoundedBg(Color.parseColor("#eef4ff"), 6f)
            dCopyPosting.setPadding(dp(10), dp(5), dp(10), dp(5))
            dCopyPosting.layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { leftMargin = dp(6) }
        }
        dCopyPosting.setOnClickListener {
            p.postingNumber?.let { copyText(it, "货件号") }
        }

        when {
            !p.parentId.isNullOrBlank() -> {
                dSplitBadge.text = "子件(母件 ${p.parentId})"
                dSplitBadge.setTextColor(Color.parseColor("#b45309"))
                dSplitBadge.setRoundedBg(Color.parseColor("#fff7e6"))
                dSplitBadge.visibility = View.VISIBLE
            }
            p.hasChildren -> {
                dSplitBadge.text = "母件"
                dSplitBadge.setTextColor(Color.parseColor("#4338ca"))
                dSplitBadge.setRoundedBg(Color.parseColor("#eef2ff"))
                dSplitBadge.visibility = View.VISIBLE
            }
            else -> dSplitBadge.visibility = View.GONE
        }

        val countdownStatuses = listOf("wait_process", "wait_stock", "wait_stick", "wait_dispatch", "dispatching")
        if (p.operateStatus in countdownStatuses && !p.shipmentDate.isNullOrBlank()) {
            val cd = countdownText(p.shipmentDate)
            // 2026-10-15:剩发 <24小时 或 已超时时红色醒目(urgent),否则橙色
            dCountdown.text = if (cd.overdue) "已超时 ${cd.text}" else "剩发 ${cd.text}"
            dCountdown.setTextColor(Color.parseColor(if (cd.urgent) COLOR_ERR else "#b45309"))
            dCountdown.setRoundedBg(Color.parseColor(if (cd.urgent) "#ffece8" else "#fff7e6"))
            dCountdown.visibility = View.VISIBLE
        } else {
            dCountdown.visibility = View.GONE
        }

        dTags.text = p.tags?.joinToString(" · ")
        dTags.visibility = if (p.tags.isNullOrEmpty()) View.GONE else View.VISIBLE

        renderProfitStrip(p)
        renderInfoList(p)
        renderSplitAnalysis(p)
        renderMoreInfo()
        renderItems(detail.items ?: p.items ?: emptyList())
        renderPhotos(p)
        renderPurchaseLinks(links)
        renderTraces()
        renderActions(p)
    }

    private fun renderProfitStrip(p: Pkg) {
        val profit = p.profit ?: run {
            dProfitStrip.visibility = View.GONE
            return
        }
        dProfitStrip.visibility = View.VISIBLE
        dProfitStrip.removeAllViews()
        addProfitCell(dProfitStrip, "订单金额", fmtMoney(p.orderAmount), Color.parseColor(COLOR_TEXT))
        addProfitCell(dProfitStrip, "采购合计", fmtMoney(p.totalPurchaseAmount), Color.parseColor(COLOR_TEXT))
        addProfitCell(dProfitStrip, profitLabelOf(p), fmtMoney(profit.profit), profitColorOf(profit.profit))
        if (profit.profitRateCost != null) {
            addProfitCell(dProfitStrip, "成本利润率", formatRate(profit.profitRateCost), profitColorOf(profit.profitRateCost))
        }
    }

    private fun renderInfoList(p: Pkg) {
        dInfoList.removeAllViews()
        addInfoRow(dInfoList, "Ozon状态", ozonStatusText(p))
        addInfoRow(dInfoList, "下单时间", fmtTimeWithWeekday(p.inProcessAt))
        addInfoRow(dInfoList, "最晚发货", fmtTimeWithWeekday(p.shipmentDate ?: p.lastDeliveryAt))
        // 订单全链路时间(2026-11-02):对齐 H5,入库/打单/交运 + 揽收/签收/退货/到货,有值才展示
        addTimeRowIf(dInfoList, "入库时间", p.stockedAt)
        // 历史已交运数据 waybill_printed_at 已回填到 dispatched_at,两值相等不再重复展示
        if (!p.waybillPrintedAt.isNullOrBlank() && p.waybillPrintedAt != p.dispatchedAt) {
            addInfoRow(dInfoList, "打单时间", fmtTimeWithWeekday(p.waybillPrintedAt))
        }
        addTimeRowIf(dInfoList, "交运时间", p.dispatchedAt)
        // 集运时间 = Ozon 交物流时间(delivering_date),缺失时回退到状态联动写入的 shipped_at
        addTimeRowIf(dInfoList, "集运时间", p.deliveringDate ?: p.shippedAt)
        addTimeRowIf(dInfoList, "签收时间", p.deliveredAt)
        addTimeRowIf(dInfoList, "退货时间", p.returnAt)
        addTimeRowIf(dInfoList, "采购到货", p.arrivedAt)
        addInfoRow(dInfoList, "重量", p.weightG?.let { "${fmtNum(it)}g" } ?: "—")
        addInfoRow(dInfoList, "销售佣金", (p.accrual?.saleFee ?: p.profit?.commission)?.let { fmtMoney(it) } ?: "—")
        // OGL 订单额外展示评分组,如「¥43.65 · Budget」
        addInfoRow(dInfoList, "国际配送(估)", buildString {
            append(p.profit?.delivery?.let { fmtMoney(it) } ?: "—")
            p.profit?.deliveryGroup?.takeIf { it.isNotBlank() }?.let { append(" · ").append(it) }
        })
        // OGL 电子服务费(估,2026-11-16):货件价值 2%,每件 15~200 卢布
        if (p.profit?.serviceFee != null) {
            addInfoRow(dInfoList, "电子服务费(估)", fmtMoney(p.profit.serviceFee))
        }
    }

    // OGL 拆包省钱分析(2026-11):applicable 时展示整件/拆包公式对比,点击卡片进列表不适用场景不显示
    private fun renderSplitAnalysis(p: Pkg) {
        dSplitAnalysisCard.removeAllViews()
        val sa = p.splitAnalysis
        if (sa?.applicable != true) {
            dSplitAnalysisCard.visibility = View.GONE
            return
        }
        dSplitAnalysisCard.visibility = View.VISIBLE
        dSplitAnalysisCard.setBackgroundColor(Color.parseColor(if (sa.operable) "#e8ffea" else "#f4faf5"))

        // 2026-11-13:整件与拆包后各包裹同属一个等级(如都"超轻小件")时,拆包无运费差异,提示简洁"不拆单"
        val sameGroup = sa.splitEligible == true &&
            sa.whole?.groupName != null &&
            sa.best?.packages?.isNotEmpty() == true &&
            sa.best.packages.all { it.groupName == sa.whole.groupName }
        if (sameGroup) {
            dSplitAnalysisCard.addView(TextView(this).apply {
                text = "不拆单,整件与拆单同属一等级"
                setTextColor(Color.parseColor("#0b7a2d"))
                textSize = 13f
                setTypeface(null, android.graphics.Typeface.BOLD)
                setPadding(dp(2), dp(4), dp(2), dp(4))
            })
            // 2026-11-26:电子服务费按货件收取,同等级拆包仍会多付 (N-1) 份服务费
            val wholeFee = sa.whole?.serviceFeeCny
            val splitFee = sa.best?.serviceFeeCny
            if (wholeFee != null && splitFee != null && splitFee > wholeFee) {
                dSplitAnalysisCard.addView(TextView(this).apply {
                    text = "拆${sa.packagesCount ?: 0}包运费相同,但需多付电子服务费 ${fmtMoney(splitFee - wholeFee)}" +
                        "(${sa.packagesCount ?: 0}份 vs 1份)"
                    setTextColor(Color.parseColor("#4e5969"))
                    textSize = 11f
                    setPadding(dp(2), 0, dp(2), dp(4))
                })
            }
            return
        }

        // 2026-11-03:标题去掉字面 ¥(fmtMoney 已带 ¥);saving 且 saveCny>0 才显示「可省」,否则「贵 X,不拆比较好」
        val saving = sa.saving == true && (sa.saveCny ?: 0.0) > 0
        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        }
        val title = TextView(this).apply {
            text = when {
                !sa.splitEligible -> "整件OGL ${fmtMoney(sa.whole?.totalCny ?: sa.whole?.deliveryCny)}"
                saving -> "拆${sa.packagesCount ?: 0}包可省 ${fmtMoney(sa.saveCny)}"
                else -> "拆${sa.packagesCount ?: 0}包贵 ${fmtMoney(Math.abs(sa.saveCny ?: 0.0))},不拆比较好"
            }
            setTextColor(Color.parseColor(if (saving) "#0b7a2d" else "#b45309"))
            textSize = 13f
            setTypeface(null, android.graphics.Typeface.BOLD)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        head.addView(title)
        val status = TextView(this).apply {
            text = when {
                !sa.splitEligible -> when (sa.reason) {
                    "multi_sku" -> "多SKU"
                    "too_many_units" -> "件数过多"
                    "single_unit" -> "单件"
                    else -> "不可拆"
                }
                sa.operable -> "可拆包"
                else -> "已发货"
            }
            setTextColor(Color.parseColor(if (sa.operable && sa.splitEligible) "#0b7a2d" else "#86909c"))
            textSize = 10f
            setRoundedBg(Color.parseColor(if (sa.operable && sa.splitEligible) "#d3f5d9" else "#f2f3f5"), 6f)
            setPadding(dp(8), dp(3), dp(8), dp(3))
        }
        head.addView(status)
        dSplitAnalysisCard.addView(head)

        // 2026-11-26:OGL 费用 = 运费 + 电子服务费,公式里补服务费/合计行
        fun costLines(freightFormula: String?, fee: Double?, total: Double?): String = buildString {
            if (!freightFormula.isNullOrBlank()) append(freightFormula)
            if (fee != null) {
                if (isNotEmpty()) append("\n")
                append("电子服务费 ").append(fmtMoney(fee)).append(" · OGL合计 ").append(fmtMoney(total))
            }
        }
        dSplitAnalysisCard.addView(
            splitBlock(
                "不拆(整件) · ${sa.whole?.groupName ?: ""}档",
                costLines(sa.whole?.formula, sa.whole?.serviceFeeCny, sa.whole?.totalCny),
                green = false
            )
        )
        for ((i, sp) in (sa.best?.packages.orEmpty()).withIndex()) {
            dSplitAnalysisCard.addView(
                splitBlock(
                    "包${i + 1} · ${sp.units}件(${sp.weightG}g, ${fmtMoney(sp.valueCny)}) · ${sp.groupName ?: ""}档",
                    costLines(sp.formula, sp.serviceFeeCny, sp.totalCny),
                    green = true
                )
            )
        }
        val totalText = buildString {
            append(sa.formula ?: "")
            if (!sa.serviceFeeFormula.isNullOrBlank()) append("\n").append(sa.serviceFeeFormula)
            if (!sa.totalFormula.isNullOrBlank()) append("\n").append(sa.totalFormula)
        }
        dSplitAnalysisCard.addView(splitBlock("合计", totalText, green = true, bold = true))
    }

    private fun splitBlock(title: String, formula: String, green: Boolean, bold: Boolean = false): LinearLayout {
        val ctx = this@OrderDetailActivity
        return LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(6) }
            setBackgroundColor(Color.parseColor(if (green) "#f0fdf4" else "#f2f3f5"))
            setPadding(dp(8), dp(6), dp(8), dp(6))
            val t = TextView(ctx).apply {
                text = title
                setTextColor(Color.parseColor(COLOR_MUTE))
                textSize = 10f
                setTypeface(null, if (bold) android.graphics.Typeface.BOLD else android.graphics.Typeface.NORMAL)
            }
            addView(t)
            val f = TextView(ctx).apply {
                text = formula
                setTextColor(Color.parseColor(if (green) "#0b7a2d" else COLOR_TEXT))
                textSize = 10f
                typeface = android.graphics.Typeface.MONOSPACE
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(2) }
            }
            addView(f)
        }
    }

    private fun renderMoreInfo() {
        val p = pkg ?: return
        dMoreToggle.text = if (infoOpen) "收起其它信息" else "更多订单信息 ›"
        dMoreInfo.visibility = if (infoOpen) View.VISIBLE else View.GONE
        dMoreInfo.removeAllViews()

        if (p.accrual != null) addInfoRow(dMoreInfo, "其它费用", p.accrual?.others?.let { fmtMoney(it) } ?: "—")
        if (p.profit?.profitRateSale != null) {
            addInfoRow(dMoreInfo, "销售利润率", formatRate(p.profit.profitRateSale!!))
        }
        addInfoRow(dMoreInfo, "买家", p.buyerName ?: "—")
        addInfoRow(dMoreInfo, "配送方式", p.deliveryMethod ?: "—")
        addInfoRow(dMoreInfo, "发货仓库", p.warehouse ?: "—")
        if (p.isReturned) {
            addInfoRow(dMoreInfo, "退货状态", returnStateText(p))
        }
        if (p.operateStatus == "cancelled") {
            addInfoRow(dMoreInfo, "取消原因", cancelReasonText(p))
        }
    }

    /** 包装照片(2026-11-11,拍照建包):横向缩略图,点击全屏预览 */
    private fun renderPhotos(p: Pkg) {
        dPhotoContainer.removeAllViews()
        val photos = p.photos.orEmpty().filter { !it.photoUrl.isNullOrBlank() }
        if (photos.isEmpty()) {
            dPhotoCard.visibility = View.GONE
            return
        }
        dPhotoCard.visibility = View.VISIBLE
        for (photo in photos) {
            // photoUrl 是后端相对路径(/uploads/pack-photos/...)，必须拼 BASE_URL 才能被 Coil 加载
            val url = photo.photoUrl?.let { Api.BASE_URL + it }
            val iv = ImageView(this).apply {
                layoutParams = LinearLayout.LayoutParams(dp(90), dp(90)).apply {
                    rightMargin = dp(8)
                }
                scaleType = ImageView.ScaleType.CENTER_CROP
                setBackgroundColor(Color.parseColor("#f2f3f5"))
                setOnClickListener { showImagePreview(url) }
            }
            iv.load(url) {
                placeholder(ColorDrawable(Color.parseColor("#f2f3f5")))
                error(ColorDrawable(Color.parseColor("#f2f3f5")))
            }
            dPhotoContainer.addView(iv)
        }
    }

    private fun renderItems(items: List<com.yochylin.scanner.model.PkgItem>) {
        dProdTitle.text = "商品(${items.size})"
        dProdContainer.removeAllViews()
        if (items.isEmpty()) {
            dProdContainer.addView(mutedText("—"))
            return
        }
        // 采购分摊按 itemId 聚合
        val allocByItem = HashMap<String, Double>()
        for (l in links) {
            for (pi in l.items ?: emptyList()) {
                // 后端采购商品行不一定带 itemId；分摊已汇总在 link.allocatedAmount，此处按商品粗略展示
            }
        }
        // 单件分摊：按链接的商品在包裹商品中的匹配（简化：不逐件拆分，分摊总额展示在链接层）
        for (it in items) {
            dProdContainer.addView(buildProductRow(it, allocByItem))
        }
    }

    private fun buildProductRow(item: com.yochylin.scanner.model.PkgItem, allocByItem: Map<String, Double>): View {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.TOP
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = 14 }
        }

        val img = ImageView(this).apply {
            layoutParams = LinearLayout.LayoutParams(dp(84), dp(84))
            scaleType = ImageView.ScaleType.CENTER_CROP
            background = android.graphics.drawable.GradientDrawable().apply {
                cornerRadius = dp(8).toFloat()
                setColor(Color.parseColor("#f2f3f5"))
            }
            clipToOutline = true
        }
        if (!item.picUrl.isNullOrBlank()) img.load(item.picUrl)
        img.setOnClickListener { showImagePreview(item.picUrl) }
        row.addView(img)

        val right = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                leftMargin = dp(10)
            }
        }

        val title = TextView(this).apply {
            text = item.title ?: "—"
            setTextColor(Color.parseColor(COLOR_TEXT))
            textSize = 13f
            maxLines = 2
            ellipsize = android.text.TextUtils.TruncateAt.END
        }
        // 商品名称链接：点击跳转 Ozon APP 商品详情页（Ozon 商品 ID 用 SKU，offerId 是卖家内部编码不能用于商品页）
        val productId = item.sku ?: item.itemId ?: item.offerId
        if (!productId.isNullOrBlank()) {
            title.setTextColor(Color.parseColor(COLOR_PRIMARY))
            title.setPadding(0, dp(2), 0, dp(2))
            title.setOnClickListener { openOzonProduct(productId) }
        }
        right.addView(title)

        // SKU 行 + 复制
        val skuRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(6), 0, 0)
        }
        val sku = TextView(this).apply {
            text = "SKU ${item.sku ?: "—"}"
            setTextColor(Color.parseColor(COLOR_MUTE))
            textSize = 11f
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        skuRow.addView(sku)
        skuRow.addView(
            copyChip("复制", Color.parseColor("#eef4ff")) { item.sku?.let { copyText(it, "SKU") } }
        )
        right.addView(skuRow)

        // OfferID 行 + 复制
        val offerRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(6), 0, 0)
        }
        val offer = TextView(this).apply {
            text = "OfferID ${item.offerId ?: "—"}"
            setTextColor(Color.parseColor(COLOR_MUTE))
            textSize = 11f
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        offerRow.addView(offer)
        offerRow.addView(
            copyChip("复制", Color.parseColor("#eef4ff")) { item.offerId?.let { copyText(it, "Offer ID") } }
        )
        right.addView(offerRow)

        val unitCost = unitCostOf(item, links)
        val gross = if (unitCost != null && item.price != null) {
            Math.round((item.price!! * 0.84 - unitCost) * 100) / 100.0
        } else null

        // 多件商品:数量红色加粗,字号加大一倍(对齐订单处理列表 ×N 整体高亮,2026-11)
        val qty = item.quantity ?: 0.0
        val qtyText = fmtNum(item.quantity)
        val pricePrefix = buildString {
            append("单价 ").append(fmtMoney(item.price))
            append("  ×")
        }
        // 高亮区间:起点取 × 号位置(pricePrefix 末位),终点取数字之后,使 ×N 整体生效
        val qtyStart = pricePrefix.length - 1
        val qtyEnd = pricePrefix.length + qtyText.length
        val priceBase = buildString {
            append(pricePrefix).append(qtyText)
            if (unitCost != null) append(" · 采购 ").append(fmtMoney(unitCost))
            if (gross != null) append(" · 毛利/件 ").append(fmtMoney(gross))
        }
        val priceLine = TextView(this).apply {
            text = if (qty > 1) {
                SpannableString(priceBase).apply {
                    setSpan(StyleSpan(Typeface.BOLD), qtyStart, qtyEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    setSpan(ForegroundColorSpan(Color.parseColor("#F53F3F")), qtyStart, qtyEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    setSpan(RelativeSizeSpan(2f), qtyStart, qtyEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                }
            } else {
                priceBase
            }
            setTextColor(Color.parseColor(COLOR_TEXT))
            textSize = 11f
            setPadding(0, dp(6), 0, 0)
        }
        right.addView(priceLine)

        // 库存行(2026-10-17):展示 Ozon 当前仓库库存 + 一键设0/设20
        val stockRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(6), 0, 0)
        }
        val stockInfo = item.offerId?.let { stockMap[it] }
        val stockTv = TextView(this).apply {
            text = when {
                stockInfo != null -> "库存 ${stockInfo.present}(预留 ${stockInfo.reserved})"
                stockLoaded -> "库存 —"
                else -> "库存 加载中…"
            }
            setTextColor(if (stockInfo != null) Color.parseColor(COLOR_TEXT) else Color.parseColor(COLOR_MUTE))
            textSize = 11f
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        stockRow.addView(stockTv)
        if (!item.offerId.isNullOrBlank()) {
            stockRow.addView(
                copyChip("设0", Color.parseColor("#ffece8"), Color.parseColor("#d93026")) { setItemStock(item, 0) }
            )
            stockRow.addView(
                copyChip("设20", Color.parseColor("#e8f7ee"), Color.parseColor("#0b7a3b")) { setItemStock(item, 20) }
            )
        }
        right.addView(stockRow)

        // 本系统重量行(2026-11):展示当前系统维护重量 + Ozon 参考,点击设置/清除
        val weightRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(6), 0, 0)
        }
        val weightTv = TextView(this).apply {
            val custom = item.customWeightG?.let { "${fmtNum(it)}g" } ?: "—"
            val ozon = item.ozonWeightG?.let { "${fmtNum(it)}g" } ?: "—"
            text = "本系统 $custom · Ozon $ozon"
            setTextColor(Color.parseColor(COLOR_TEXT))
            textSize = 11f
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        weightRow.addView(weightTv)
        weightRow.addView(
            copyChip("设置", Color.parseColor("#fff7ed"), Color.parseColor("#d97706")) {
                editSkuWeight(item)
            }
        )
        right.addView(weightRow)

        // 本系统别名行(2026-11-16):展示当前别名,点击设置/清除
        val aliasRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(4), 0, 0)
        }
        val aliasTv = TextView(this).apply {
            text = "别名 ${item.customAlias?.takeIf { it.isNotBlank() } ?: "—"}"
            setTextColor(Color.parseColor(COLOR_TEXT))
            textSize = 11f
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        aliasRow.addView(aliasTv)
        aliasRow.addView(
            copyChip("设置", Color.parseColor("#eef4ff"), Color.parseColor("#165dff")) {
                editSkuAlias(item)
            }
        )
        right.addView(aliasRow)

        // 跟卖快照行(2026-10-27):展示下单时的跟卖快照,对比出售价与跟卖
        val snap = item.sku?.trim()?.let { pwSnapMap[it] }
        val sellerCountEl = snap?.get("seller_count")
        if (snap != null && sellerCountEl != null && !sellerCountEl.isJsonNull) {
            right.addView(buildPwSnapRow(snap))
        }

        row.addView(right)
        return row
    }

    /** 跟卖快照行(2026-10-30 改三行): 第1行排名 / 第2行最低价 / 第3行中位数
     *  第2/3行格式对齐:金额 + 高低比较(带符号金额差 + 百分比),颜色 高=红 低=绿 平=灰 */
    private fun buildPwSnapRow(snap: JsonObject): TextView {
        fun num(key: String): Double? = snap.get(key)?.takeIf { !it.isJsonNull }?.asDouble
        fun int(key: String): Int? = snap.get(key)?.takeIf { !it.isJsonNull }?.asInt

        val sellerCount = int("seller_count") ?: 0
        val rank = int("my_rank")
        val cheapest = int("is_cheapest") == 1
        val myPrice = num("my_price")
        val minPrice = num("min_price")
        val medianPrice = num("median_price")

        val sb = SpannableStringBuilder()

        // 第1行：排名信息
        sb.append("跟卖(下单时) 排名 ")
        val s1 = sb.length
        sb.append(if (rank != null) "#$rank/${sellerCount + 1}" else "—")
        sb.setSpan(
            ForegroundColorSpan(if (cheapest) Color.parseColor("#16a34a") else Color.parseColor(COLOR_PRIMARY)),
            s1, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
        )
        sb.setSpan(StyleSpan(Typeface.BOLD), s1, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        sb.append("\n")

        // 第2/3行公共渲染:基准金额 + 与我的价的高低比较(金额差+百分比)
        fun appendCompareLine(label: String, base: Double?, gapAbs: Double?, gapPct: Double?) {
            sb.append(label).append(" ")
            val sp = sb.length
            sb.append(fmtMoney(base))
            sb.setSpan(ForegroundColorSpan(Color.parseColor(COLOR_TEXT)), sp, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.setSpan(StyleSpan(Typeface.BOLD), sp, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            if (myPrice != null && base != null) {
                // 金额差/百分比:优先用后端算好的,缺失则现算(与 web 端 vsMedianMark 同口径)
                val diff = gapAbs ?: Math.round((myPrice - base) * 100) / 100.0
                val pct = gapPct ?: (if (base > 0) Math.round(diff / base * 1000) / 10.0 else null)
                val s = sb.length
                val text = when {
                    diff > 0 -> "  比${label}高 +${String.format(Locale.US, "%.2f", diff)}"
                    diff < 0 -> "  比${label}低 -${String.format(Locale.US, "%.2f", -diff)}"
                    else -> "  与${label}持平"
                } + if (pct != null && diff != 0.0) "(${if (diff > 0) "+" else ""}${fmtNum(pct)}%)" else ""
                sb.append(text)
                sb.setSpan(
                    ForegroundColorSpan(
                        when {
                            diff > 0 -> Color.parseColor("#dc2626")
                            diff < 0 -> Color.parseColor("#16a34a")
                            else -> Color.parseColor(COLOR_MUTE)
                        }
                    ),
                    s, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
                )
                sb.setSpan(StyleSpan(Typeface.BOLD), s, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
        }

        // 第2行：最低价信息
        appendCompareLine("最低", minPrice, num("gap_abs"), num("gap_pct"))
        sb.append("\n")

        // 第3行：中位数信息(与最低行同格式,金额差/百分比现算)
        appendCompareLine("中位", medianPrice, null, null)

        return TextView(this).apply {
            text = sb
            textSize = 11f
            setTextColor(Color.parseColor("#6b7280"))
            setRoundedBg(Color.parseColor("#f8fafc"), 6f)
            setPadding(dp(8), dp(6), dp(8), dp(6))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(6) }
        }
    }

    private fun renderPurchaseLinks(links: List<PurchaseLink>) {
        dPoContainer.removeAllViews()
        if (links.isEmpty()) {
            dPoContainer.addView(mutedText("未录入采购"))
            return
        }
        for (l in links) {
            dPoContainer.addView(buildPurchaseLinkRow(l))
        }
    }

    private fun buildPurchaseLinkRow(l: PurchaseLink): View {
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#fafafa"))
            setPadding(12, 10, 12, 10)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = 8 }
        }

        // 头部：平台 + 单号 + 复制 + 状态
        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val platform = TextView(this).apply {
            text = platformLabel(l.platform)
            setTextColor(Color.parseColor("#7d4dd3"))
            textSize = 10f
            setRoundedBg(Color.parseColor("#f5efff"))
            setPadding(6, 2, 6, 2)
        }
        head.addView(platform)

        val sn = TextView(this).apply {
            text = l.purchaseSn ?: "#${l.purchaseOrderId ?: l.id}"
            setTextColor(Color.parseColor(COLOR_TEXT))
            textSize = 11f
            typeface = android.graphics.Typeface.MONOSPACE
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                leftMargin = 8
            }
        }
        head.addView(sn)

        head.addView(
            copyChip("复制", Color.parseColor("#eef4ff")) {
                if (!l.purchaseSn.isNullOrBlank()) copyText(l.purchaseSn!!, "采购单号")
            }
        )

        // 打开平台 APP（如已安装）；否则浏览器打开平台搜索页
        val openApp = TextView(this).apply {
            text = "打开APP"
            setTextColor(Color.parseColor("#7d4dd3"))
            textSize = 11f
            setRoundedBg(Color.parseColor("#f5efff"), 6f)
            setPadding(dp(12), dp(6), dp(12), dp(6))
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                leftMargin = dp(8)
            }
            visibility = if (l.purchaseSn.isNullOrBlank()) View.GONE else View.VISIBLE
        }
        openApp.setOnClickListener {
            openPlatformApp(l.platform, l.purchaseSn)
        }
        head.addView(openApp)

        card.addView(head)

        // 采购信息四行(2026-10-28 参考订单列表采购卡格式:时间+发货状态 / 卖家+买家 / 金额+数量)
        val count = l.items?.sumOf { (it.number ?: it.num ?: 1.0) } ?: 0.0
        val poTime = l.poPayAt ?: l.poGmtCreate

        // 第二行：采购时间 + 发货状态
        val time = TextView(this).apply {
            text = buildString {
                append("采购时间:").append(fmtTimeWithWeekday(poTime))
                if (!poTime.isNullOrBlank()) append("  ")
                append("发货状态:").append(poStatusLabel(l.poStatus))
            }
            setTextColor(Color.parseColor(COLOR_MUTE))
            textSize = 10f
            setPadding(0, 4, 0, 0)
        }
        time.visibility = if (poTime.isNullOrBlank() && l.poStatus.isNullOrBlank()) View.GONE else View.VISIBLE
        card.addView(time)

        // 第三行：采购卖家 + 采购买家账号(卖家名来自平台搜索补全回填)
        val seller = TextView(this).apply {
            text = buildString {
                append("采购卖家:").append(l.sellerName ?: "—")
                if (!l.buyerAccount.isNullOrBlank()) append("  采购买家:").append(l.buyerAccount)
            }
            setTextColor(Color.parseColor(COLOR_MUTE))
            textSize = 10f
            setPadding(0, 4, 0, 0)
        }
        seller.visibility = if (l.sellerName.isNullOrBlank() && l.buyerAccount.isNullOrBlank()) View.GONE else View.VISIBLE
        card.addView(seller)

        // 第四行：采购金额 + 采购数量
        val amount = TextView(this).apply {
            text = buildString {
                append("采购金额:").append(fmtMoney(l.allocatedAmount))
                if (count > 0) append("  采购数量:×").append(fmtNum(count))
            }
            setTextColor(Color.parseColor(COLOR_MUTE))
            textSize = 10f
            setPadding(0, 4, 0, 0)
        }
        amount.visibility = if (l.allocatedAmount == null && count <= 0) View.GONE else View.VISIBLE
        card.addView(amount)

        // 采购商品
        for (pi in l.items ?: emptyList()) {
            card.addView(buildPurchaseGoodsRow(pi))
        }

        // 物流(2026-11-08:拼多多一单多包裹,主行=公司+主单号+等N个,多包裹时追加全部单号行)
        if (!l.poLogisticsNo.isNullOrBlank()) {
            val multi = l.packageCount > 1
            val logi = TextView(this).apply {
                text = buildString {
                    append(l.poLogisticsCompany ?: "").append(" ").append(l.poLogisticsNo)
                    if (multi) append("（等").append(l.packageCount).append("个）")
                }.trim()
                setTextColor(Color.parseColor(COLOR_PRIMARY))
                textSize = 10f
                setPadding(0, 4, 0, 0)
            }
            logi.setOnClickListener {
                copyText(l.poLogisticsNo!!, "快递单号")
            }
            card.addView(logi)
            // 多包裹:列出其余全部快递单号,点击复制全部
            l.packagesDisplay?.let { display ->
                val logiMore = TextView(this).apply {
                    text = "包裹:$display"
                    setTextColor(Color.parseColor(COLOR_MUTE))
                    textSize = 10f
                    setPadding(0, 2, 0, 0)
                }
                logiMore.setOnClickListener {
                    copyText(display, "快递单号")
                }
                card.addView(logiMore)
            }
        }

        // 采购超24h未发货 / 物流超24h未揽收 提醒(2026-10-17,对齐列表页,时长可读)
        if (l.poStatus == "wait_pay" || l.poStatus == "wait_send") {
            val unshippedHours = hoursSince(parseIsoTime(l.poPayAt ?: l.poGmtCreate))
            if (unshippedHours > 24) {
                card.addView(
                    alertText(
                        "⚠ 采购下单 ${fmtDurationHours(unshippedHours)} 未发货",
                        0xFFFFECE8.toInt(), 0xFFF53F3F.toInt()
                    )
                )
            }
        }
        if (!l.poLogisticsNo.isNullOrBlank()) {
            val traceJson = l.traceJson ?: ""
            // 已揽收判断(2026-10-18):物流措辞不同,覆盖揽收词+真实物流轨迹特征词
            // (极兔等缺揽收节点只有"快件到达/离开",出现任意一条真实物流轨迹即视为已揽收)
            val pickedUp = traceJson.contains("揽收") || traceJson.contains("揽件") ||
                traceJson.contains("已取件") || traceJson.contains("已收取") || traceJson.contains("已收件") ||
                traceJson.contains("快件") || traceJson.contains("包裹") ||
                traceJson.contains("到达") || traceJson.contains("离开") || traceJson.contains("发往") ||
                traceJson.contains("派送") || traceJson.contains("派件") ||
                traceJson.contains("签收") || traceJson.contains("暂存") ||
                traceJson.contains("已收入") || traceJson.contains("抵达")
            if (!pickedUp) {
                val staleHours = hoursSince(parseIsoTime(l.poSendAt ?: l.poGmtCreate))
                if (staleHours > 24) {
                    card.addView(
                        alertText(
                            "🚚 物流 ${fmtDurationHours(staleHours)} 未揽收",
                            0xFFFFF7E8.toInt(), 0xFFFF7D00.toInt()
                        )
                    )
                }
            }
        }

        return card
    }

    /** 超时提醒 TextView(详情页采购卡片,2026-10-17) */
    private fun alertText(text: String, bgColor: Int, fgColor: Int): TextView = TextView(this).apply {
        this.text = text
        setTextColor(fgColor)
        textSize = 11f
        setRoundedBg(bgColor, 6f)
        setPadding(dp(8), dp(4), dp(8), dp(4))
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = dp(6)
        }
    }

    /** 打开平台 APP：优先直接唤起 APP 的 deep link scheme（不经过浏览器），失败才用浏览器打开 H5 */
    private fun openPlatformApp(platform: String?, sn: String?) {
        if (sn.isNullOrBlank()) {
            toast("无采购单号")
            return
        }
        val (schemes, webUrl) = platformDeepLink(platform, sn)
        // 依次尝试候选 scheme：第一个能被系统解析（说明已安装对应 APP）的 scheme 直接拉起
        for (scheme in schemes) {
            val appIntent = Intent(Intent.ACTION_VIEW, Uri.parse(scheme)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (packageManager.resolveActivity(appIntent, 0) != null) {
                runCatching {
                    startActivity(appIntent)
                    return
                }.onFailure { /* 拉起失败，尝试下一个候选 */ }
            }
        }
        // 兜底：浏览器打开 H5 订单详情页（H5 会引导跳转 APP）
        runCatching {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(webUrl)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }.onFailure { toast("未找到可跳转的应用") }
    }

    /**
     * 平台 → (候选 deep link scheme 列表, 浏览器兜底 URL)
     * 拼多多：pinduoduo://com.xunmeng.pinduoduo/<H5路径>（实测拼多多 APP 注册的唤起协议，可直接打开订单详情）
     */
    private fun platformDeepLink(platform: String?, sn: String): Pair<List<String>, String> {
        val enc = Uri.encode(sn)
        return when (platform?.lowercase()) {
            "pdd", "yangkeduo", "拼多多" ->
                listOf(
                    "pinduoduo://com.xunmeng.pinduoduo/order.html?order_sn=$enc",
                    "pinduoduo://"
                ) to "https://mobile.yangkeduo.com/order.html?order_sn=$enc"
            "1688", "alibaba", "阿里巴巴" -> {
                // 1688 真实唤起协议（从 qr.1688.com 分享落地页提取）：
                // wireless1688://ma.m.1688.com/plugin?url=<编码的1688 H5 页面地址>
                // 单号为长数字(1688 订单号)时直接打开订单详情页；否则打开订单列表搜索页
                val h5Url = if (enc.matches(Regex("\\d{10,}"))) {
                    "https://air.1688.com/app/ctf-page/order-detail/index.html?orderId=$enc"
                } else {
                    "https://air.1688.com/app/ctf-page/trade-order-list/buyer-order-list.html?word=$enc"
                }
                val plugin = "wireless1688://ma.m.1688.com/plugin?url=" + Uri.encode(h5Url)
                listOf(plugin, "wireless1688://") to h5Url
            }
            "taobao", "淘宝" -> {
                // 淘宝唤起策略（按优先级尝试）：
                // 1) dps://p?url=<编码H5>：淘宝分享链接用的协议，部分版本/机型可解析
                // 2) tbopen://m.taobao.com/tbopen/index.html?h5Url=<编码H5>：淘宝官方跳转协议，实测可解析到 Welcome 路由
                // 3) taobao://h5.m.taobao.com/mlapp/odetail.html?orderId=...：直接交给淘宝内置浏览器打开
                // 4) taobao:// 裸协议兜底
                // 订单详情 H5 使用淘宝真实详情页 m.m.taobao.com/wow/z/app/tb-trade/odetail/h5-home
                val h5Url = if (enc.matches(Regex("\\d{10,}"))) {
                    "https://m.m.taobao.com/wow/z/app/tb-trade/odetail/h5-home?orderId=$enc"
                } else {
                    "https://s.taobao.com/search?q=$enc"
                }
                val dps = "dps://p?url=" + Uri.encode("https://h5.m.taobao.com/mlapp/odetail.html?orderId=$enc&bizOrderId=$enc")
                val tbopen = "tbopen://m.taobao.com/tbopen/index.html?source=erp&h5Url=" + Uri.encode(h5Url)
                val taobaoDirect = "taobao://h5.m.taobao.com/mlapp/odetail.html?orderId=$enc"
                listOf(dps, tbopen, taobaoDirect, "taobao://") to h5Url
            }
            "tmall", "天猫" -> listOf("tmall://") to "https://s.tmall.com/search?q=$enc"
            "douyin", "抖音", "抖音小店" -> listOf("snssdk1128://") to "https://www.douyin.com/search/$enc"
            "amazon", "亚马逊" -> listOf("https://www.amazon.com/gp/your-account/order-details?orderID=$enc") to "https://www.amazon.com/gp/your-account/order-details?orderID=$enc"
            "ozon" -> {
                // Ozon 卖家后台查单(域名可经 BuildConfig.OZON_SELLER_BASE_URL 调整,如切换 lotmi.cn)
                val ozonSearch = "${BuildConfig.OZON_SELLER_BASE_URL}/app/orders/search?search=$enc"
                listOf(ozonSearch) to ozonSearch
            }
            else -> listOf("https://www.google.com/search?q=$enc") to "https://www.google.com/search?q=$enc"
        }
    }

    // ── Scheme 诊断（临时调试入口）：探测拼多多/淘宝/1688 安装情况与可解析的 scheme ──
    private fun showSchemeDiag() {
        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) { buildDiagText() }
            showStyledConfirmDialog(
                title = "Scheme 诊断（可解析=✅）",
                message = result,
                confirmText = "复制",
                cancelText = "关闭",
            ) {
                copyText(result, "诊断结果")
            }
        }
    }

    private fun buildDiagText(): String {
        val pm = packageManager
        val sb = StringBuilder()
        val testSn = "TEST123"
        val testOrderId = "5127855985039010728"
        val testTaobaoOrderId = "5127527522039001546"
        val platforms = listOf(
            Triple("拼多多", "com.xunmeng.pinduoduo", listOf(
                "pinduoduo://",
                "pinduoduo://com.xunmeng.pinduoduo/order.html?order_sn=$testSn",
                "pinduoduo://com.xunmeng.pinduoduo/order?order_sn=$testSn",
                "pinduoduo://com.xunmeng.pinduoduo/order_detail?order_sn=$testSn",
                "pinduoduo://order.html?order_sn=$testSn",
                "pinduoduo://order_detail?order_sn=$testSn",
                // 商品详情已不走 scheme(pinduoduo:// 商品路径会被路由到首页),
                // 改由 openSourceProduct 用 https 商品页 + setPackage(com.xunmeng.pinduoduo)
                "pddopen://",
                "pdd://",
                "https://mobile.yangkeduo.com/order.html?order_sn=$testSn",
                "http://app.yangkeduo.com/universal-link?scheme=pinduoduo%3A%2F%2Fcom.xunmeng.pinduoduo%2Forder.html%3Forder_sn%3D$testSn"
            )),
            Triple("淘宝", "com.taobao.taobao", listOf(
                "dps://p?url=" + Uri.encode("https://h5.m.taobao.com/mlapp/odetail.html?orderId=$testTaobaoOrderId&bizOrderId=$testTaobaoOrderId"),
                "tbopen://m.taobao.com/tbopen/index.html?source=erp&h5Url=" + Uri.encode("https://m.m.taobao.com/wow/z/app/tb-trade/odetail/h5-home?orderId=$testTaobaoOrderId"),
                "taobao://h5.m.taobao.com/mlapp/odetail.html?orderId=$testTaobaoOrderId",
                "taobao://",
                "taobao://item?id=1",
                "taobao://tmall.com/item.htm?id=1",
                "taobao://item.taobao.com/item.htm?id=664135953034",
                "dps://p?url=" + Uri.encode("https://item.taobao.com/item.htm?id=664135953034"),
                "tbopen://m.taobao.com/tbopen/index.html?h5Url=" + Uri.encode("https://item.taobao.com/item.htm?id=664135953034"),
                "tbopen://",
                "tbopen://m.taobao.com/tbopen/index.html",
                "https://item.taobao.com/item.htm?id=1"
            )),
            Triple("1688", "com.alibaba.wireless", listOf(
                "wireless1688://ma.m.1688.com/plugin?url=" + Uri.encode("https://air.1688.com/app/ctf-page/order-detail/index.html?orderId=$testOrderId"),
                "wireless1688://ma.m.1688.com/plugin?url=" + Uri.encode("https://air.1688.com/app/ctf-page/trade-order-list/buyer-order-list.html?word=$testSn"),
                "wireless1688://",
                "wireless1688://orderDetail?orderId=1",
                "wireless1688://order/detail?orderId=1",
                "wireless1688://ma.m.1688.com/plugin?url=" + Uri.encode("https://detail.m.1688.com/offer/989472258361.html"),
                "wireless1688://detail.m.1688.com/offer/989472258361.html",
                "wireless1688://detail.1688.com/offer/989472258361.html",
                "https://detail.1688.com/offer/1.html",
                "https://air.1688.com/app/ctf-page/trade-order-list/buyer-order-list.html?word=$testSn"
            )),
            Triple("咸鱼", "com.taobao.idlefish", listOf(
                "fleamarket://",
                "fleamarket://item?id=1063009424954",
                "fleamarket://2.taobao.com/onepiece?itemId=1063009424954",
                "https://www.goofish.com/item?id=1063009424954"
            )))
        for ((name, pkgName, uris) in platforms) {
            sb.append("■ ").append(name).append('\n')
            val installed = runCatching { pm.getPackageInfo(pkgName, 0) }.isSuccess
            sb.append("  安装: ").append(if (installed) "是" else "否").append('\n')
            if (installed) {
                for (uri in uris) {
                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(uri))
                    val info = pm.resolveActivity(intent, 0)
                    if (info != null) {
                        sb.append("  ✅ ").append(uri).append('\n')
                        sb.append("     → ").append(info.activityInfo?.packageName ?: "?").append('/').append(info.activityInfo?.name ?: "?").append('\n')
                    }
                }
            }
            sb.append('\n')
        }
        return sb.toString().trim()
    }

    private fun buildPurchaseGoodsRow(pi: com.yochylin.scanner.model.PurchaseItem): View {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = 6 }
        }
        val img = ImageView(this).apply {
            layoutParams = LinearLayout.LayoutParams(dp(56), dp(56))
            scaleType = ImageView.ScaleType.CENTER_CROP
            background = android.graphics.drawable.GradientDrawable().apply {
                cornerRadius = dp(6).toFloat()
                setColor(Color.parseColor("#f2f3f5"))
            }
            clipToOutline = true
        }
        val pic = pi.thumbUrl ?: pi.picUrl
        if (!pic.isNullOrBlank()) img.load(pic)
        img.setOnClickListener { showImagePreview(pic) }
        row.addView(img)

        val right = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                leftMargin = 8
            }
        }
        val name = TextView(this).apply {
            text = pi.goodsName ?: pi.title ?: "采购商品"
            setTextColor(Color.parseColor(COLOR_TEXT))
            textSize = 11f
            maxLines = 1
        }
        right.addView(name)
        val spec = TextView(this).apply {
            text = buildString {
                if (!pi.spec.isNullOrBlank()) append(pi.spec).append(" · ")
                // fmtMoney 自带 ¥ 前缀,不再拼字面 ¥(2026-11-03)
                append(pi.price?.let { fmtMoney(it) } ?: "—")
                append(" × ").append(fmtNum(pi.number ?: pi.num ?: 1.0))
            }
            setTextColor(Color.parseColor(COLOR_MUTE))
            textSize = 10f
        }
        right.addView(spec)
        row.addView(right)
        return row
    }

    // ── 操作记录时间线(2026-11):按订单展示 op_order_log,排查入库/打单/发运等全链路 ──
    private suspend fun loadOpLogs() {
        try {
            val data = Api.get("/admin/api/order-process/logs", mapOf("packageId" to packageId, "pageSize" to 50))
            if (!data.isJsonObject) return
            val list = data.asJsonObject.getAsJsonArray("list") ?: return
            renderOpLogs(list)
        } catch (e: Exception) {
            // 操作记录加载失败静默,不影响订单详情主流程
        }
    }

    private fun renderOpLogs(list: JsonArray) {
        dOpLogCard.visibility = View.VISIBLE
        dOpLogTitle.text = "操作记录(${list.size()})"
        dOpLogContainer.removeAllViews()
        if (list.size() == 0) {
            dOpLogContainer.addView(mutedText("暂无操作记录"))
            return
        }
        for (el in list) {
            if (el.isJsonObject) dOpLogContainer.addView(buildOpLogRow(el.asJsonObject))
        }
    }

    /** 单条操作记录行: 时间 + 动作名 + 结果 + 描述,按结果着色 */
    private fun buildOpLogRow(o: JsonObject): View {
        val actionName = o.optString("actionName").ifBlank { o.optString("action") }
        val message = o.optString("message")
        val result = o.optString("result").ifBlank { "info" }
        val resultColor = when (result) {
            "success" -> Color.parseColor("#00b42a")
            "failed" -> Color.parseColor("#f53f3f")
            "pending", "warning" -> Color.parseColor("#d97706")
            else -> Color.parseColor(COLOR_MUTE)
        }
        val time = fmtTime(o.optString("createdAt"))

        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.TOP
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(8) }
        }

        // 结果圆点
        row.addView(TextView(this).apply {
            text = "●"
            setTextColor(resultColor)
            textSize = 8f
            layoutParams = LinearLayout.LayoutParams(dp(14), ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(3) }
        })

        val right = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }

        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        head.addView(TextView(this).apply {
            text = actionName
            setTextColor(Color.parseColor(COLOR_TEXT))
            textSize = 11f
            typeface = android.graphics.Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        })
        head.addView(TextView(this).apply {
            text = time
            setTextColor(Color.parseColor(COLOR_MUTE))
            textSize = 10f
        })
        right.addView(head)

        if (message.isNotBlank()) {
            right.addView(TextView(this).apply {
                text = message
                setTextColor(resultColor)
                textSize = 10f
                setMaxLines(3)
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(2) }
            })
        }
        row.addView(right)
        return row
    }

    private fun renderTraces() {
        if (traces.isEmpty()) {
            dTraceCard.visibility = View.GONE
            return
        }
        dTraceCard.visibility = View.VISIBLE
        dTraceTitle.text = "国内物流轨迹(${traces.size})"
        dTraceContainer.removeAllViews()

        // 按快递单号分组(后端已最新在前,groupBy 保持首次出现顺序)
        val grouped = traces.groupBy { it.logisticsNo ?: "" }
        for ((no, list) in grouped) {
            dTraceContainer.addView(buildTraceGroup(no, list))
        }

        // 全局展开/收起按钮:存在可展开(>1条)的组时才显示
        val expandable = grouped.values.any { it.size > 1 }
        if (expandable) {
            val allOpen = grouped.keys.isNotEmpty() && traceOpenGroups.containsAll(grouped.keys)
            dTraceToggle.text = if (allOpen) "收起全部" else "展开全部 ${traces.size} 条"
            dTraceToggle.visibility = View.VISIBLE
        } else {
            dTraceToggle.visibility = View.GONE
        }
    }

    /** 单个快递单号的轨迹分组:标题行(公司+单号+展开入口) + 轨迹行,默认只显示最新 1 条 */
    private fun buildTraceGroup(logisticsNo: String, list: List<Trace>): View {
        val expanded = logisticsNo in traceOpenGroups
        val visible = if (expanded) list else list.take(1)
        val company = list.firstOrNull()?.company ?: ""

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#fafafa"))
            setPadding(10, 8, 10, 8)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = 8 }
        }

        // 标题行:整行点击切换该快递单号的展开/收起
        val head = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setOnClickListener {
                if (expanded) traceOpenGroups.remove(logisticsNo) else traceOpenGroups.add(logisticsNo)
                renderTraces()
            }
        }

        val dot = TextView(this).apply {
            text = "●"
            setTextColor(Color.parseColor(COLOR_PRIMARY))
            textSize = 8f
        }
        head.addView(dot)

        val title = TextView(this).apply {
            text = when {
                !logisticsNo.isNullOrBlank() -> listOf(company, logisticsNo).filter { it.isNotBlank() }.joinToString(" ")
                !company.isNullOrBlank() -> company
                else -> "全部轨迹"
            }
            setTextColor(Color.parseColor(COLOR_TEXT))
            textSize = 11f
            typeface = android.graphics.Typeface.MONOSPACE
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                leftMargin = dp(6)
            }
        }
        head.addView(title)

        if (!logisticsNo.isNullOrBlank()) {
            head.addView(
                copyChip("复制", Color.parseColor("#eef4ff")) {
                    copyText(logisticsNo, "快递单号")
                }
            )
        }

        if (list.size > 1) {
            val toggle = TextView(this).apply {
                text = if (expanded) "收起" else "展开 ${list.size - 1} 条 ›"
                setTextColor(Color.parseColor(COLOR_PRIMARY))
                textSize = 10f
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    leftMargin = dp(8)
                }
            }
            head.addView(toggle)
        }
        card.addView(head)

        for (t in visible) {
            card.addView(buildTraceRow(t))
        }
        return card
    }

    /** 单条轨迹行: 时间 + 描述 */
    private fun buildTraceRow(t: Trace): View {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = 6 }
        }
        val time = TextView(this).apply {
            text = fmtTimeWithWeekday(t.traceAt ?: t.trace_at)
            setTextColor(Color.parseColor(COLOR_MUTE))
            textSize = 10f
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        }
        row.addView(time)
        val desc = TextView(this).apply {
            text = t.description ?: t.company ?: ""
            setTextColor(Color.parseColor(COLOR_TEXT))
            textSize = 10f
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                leftMargin = dp(8)
            }
        }
        row.addView(desc)
        return row
    }

    // ── 操作条 ──
    private fun renderActions(p: Pkg) {
        dActionBar.removeAllViews()
        setActionBarWide(false) // 默认按内容宽度排列(可滚动)

        // 采购（进入三步采购流程;统一文案为"采购",不再区分编辑/新增）
        val launchPurchase = {
            purchaseLauncher.launch(Intent(this, PurchaseActivity::class.java).putExtra("packageId", packageId))
        }

        // 已搁置订单：仅 采购 + 取消搁置(蓝底白字主按钮,2026-11-08)
        if (p.isIgnored) {
            dActionBar.addView(actionButton("采购", launchPurchase))
            dActionBar.addView(primaryActionButton("取消搁置") { onIgnore(p) })
            return
        }

        // 2026-11-13:待采购订单仅"搁置+采购"两个按钮,参考采购管理"保存并入库/保存"等宽占满一行
        if (p.operateStatus == "wait_process") {
            setActionBarWide(true)
            dActionBar.addView(wideActionButton("搁置", "#f2f3f5", COLOR_TEXT) { onIgnore(p) })
            dActionBar.addView(wideActionButton("采购", COLOR_PRIMARY, "#ffffff") { launchPurchase() })
            return
        }

        // 搁置统一放在最左(2026-11-08)
        dActionBar.addView(actionButton("搁置") { onIgnore(p) })

        // 采购(非待采购状态为普通按钮)
        dActionBar.addView(actionButton("采购", launchPurchase))

        // 待入库(可入库):同步物流 + 入库(入库最右);待打单:同步物流(2026-11-08)
        val stockableOzonStatuses = setOf("awaiting_packaging", "awaiting_registration", "awaiting_deliver")
        val canShip = p.operateStatus == "wait_stock" && p.ozonStatus in stockableOzonStatuses
        val isWaitStick = p.operateStatus == "wait_stick"
        if ((canShip || isWaitStick) && links.isNotEmpty()) {
            dActionBar.addView(actionButton("同步物流") { onSyncLogistics() })
        }
        if (canShip) {
            dActionBar.addView(actionButton("入库") { onShip(p) })
        }

        // 待发运/交运中/集运中/已签收/已成功/已退货/已取消:搁置+采购+同步订单(蓝底白字主按钮,最右)
        val syncOrderStatuses = setOf(
            "wait_dispatch", "dispatching", "delivering",
            "signed", "settled", "returned", "cancelled"
        )
        if (p.operateStatus in syncOrderStatuses) {
            dActionBar.addView(primaryActionButton("同步订单") { onSync() })
        }
    }

    /** 搁置/取消搁置(2026-11-08):搁置时二次确认,取消搁置直接执行 */
    private fun onIgnore(p: Pkg) {
        val ignored = !p.isIgnored
        val doIgnore = {
            lifecycleScope.launch {
                try {
                    Api.post(
                        "/admin/api/order-process/ignore",
                        mapOf("packageId" to p.id, "ignored" to ignored)
                    ).asJsonObject
                    toast(if (ignored) "已搁置" else "已恢复")
                    markChanged()
                    loadDetail()
                } catch (e: Exception) {
                    if (e is ApiException && e.code == 401) {
                        toast("登录已过期,请重新登录")
                        goLogin()
                    } else {
                        toast(e.message ?: "操作失败")
                    }
                }
            }
        }
        if (ignored) {
            showStyledConfirmDialog(
                title = "搁置订单",
                message = "搁置后该订单将不再参与入库/发运等流转，可在订单列表「已搁置」中查看并恢复。确定搁置吗？",
                confirmText = "确定搁置",
                confirmStyle = DialogButtonStyle.DANGER,
            ) {
                doIgnore()
            }
        } else {
            doIgnore()
        }
    }

    /** 详情页操作按钮：统一浅蓝底 + 主色文字风格 */
    private fun actionButton(text: String, onClick: () -> Unit): TextView {
        return TextView(this).apply {
            this.text = text
            setTextColor(Color.parseColor(COLOR_PRIMARY))
            textSize = 14f
            setRoundedBg(Color.parseColor("#e8f3ff"), 10f)
            setPadding(dp(24), dp(14), dp(24), dp(14))
            val lp = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
            lp.rightMargin = dp(10)
            layoutParams = lp
            setOnClickListener { onClick() }
        }
    }

    /** 等宽按钮(2026-11-13,参考采购管理"保存并入库/保存",两个按钮几乎占满一行) */
    private fun wideActionButton(text: String, bgColor: String, textColor: String, onClick: () -> Unit): TextView {
        return TextView(this).apply {
            this.text = text
            setTextColor(Color.parseColor(textColor))
            textSize = 15f
            gravity = Gravity.CENTER
            setRoundedBg(Color.parseColor(bgColor), 10f)
            setPadding(dp(16), dp(13), dp(16), dp(13))
            // dActionBar 位于 HorizontalScrollView 内,weight 均分不生效,
            // 按屏幕宽度显式均分:视口宽 - 操作条 padding(8*2) - 两按钮左右 margin(6*2*2) 后取一半
            val screenW = resources.displayMetrics.widthPixels
            val half = (screenW - dp(16) - dp(24)) / 2
            val lp = LinearLayout.LayoutParams(half, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                leftMargin = dp(6)
                rightMargin = dp(6)
            }
            layoutParams = lp
            setOnClickListener { onClick() }
        }
    }

    /** 操作条是否等宽铺满一行(待采购订单的"搁置+采购"两个按钮,2026-11-13) */
    private fun setActionBarWide(wide: Boolean) {
        val lp = dActionBar.layoutParams
        lp.width = if (wide) ViewGroup.LayoutParams.MATCH_PARENT else ViewGroup.LayoutParams.WRAP_CONTENT
        dActionBar.layoutParams = lp
    }

    /** 详情页主操作按钮：蓝底白字(待采集/待采购订单的采购按钮,2026-11-08) */
    private fun primaryActionButton(text: String, onClick: () -> Unit): TextView {
        return TextView(this).apply {
            this.text = text
            setTextColor(Color.WHITE)
            textSize = 14f
            setRoundedBg(Color.parseColor(COLOR_PRIMARY), 10f)
            setPadding(dp(24), dp(14), dp(24), dp(14))
            val lp = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
            lp.rightMargin = dp(10)
            layoutParams = lp
            setOnClickListener { onClick() }
        }
    }

    // ── 操作实现 ──
    private fun onSync() {
        // 同步接口可能耗时较长(2026-10-18):模态提示"正在同步订单中",至少展示800ms(对齐入库效果)
        runWithBlockingLoading("正在同步订单，请稍候…") {
            try {
                val r = Api.post("/admin/api/order-process/sync-package", mapOf("packageId" to packageId)).asJsonObject
                val parts = mutableListOf<String>()
                parts.add(if (r.optBoolean("orderSynced")) "订单已同步" else "订单未更新")
                val accrualRows = r.optInt("accrualRows", -1)
                if (accrualRows >= 0) parts.add("应计 $accrualRows 行")
                val before = r.get("statusBefore")?.asJsonObject
                val after = r.get("statusAfter")?.asJsonObject
                if (before != null && after != null) {
                    val b = before.optString("ozon") + "/" + before.optString("operate")
                    val a = after.optString("ozon") + "/" + after.optString("operate")
                    if (b != a) parts.add("状态 $b → $a")
                }
                toast("同步完成:" + parts.joinToString(" · "))
                markChanged()
                loadDetail()
            } catch (e: Exception) {
                handleError(e)
            }
        }
    }

    private fun onShip(p: Pkg) {
        val totalQty = (p.items?.sumOf { it.quantity ?: 0.0 } ?: 0.0).toLong()
        val doShip = {
            // 入库接口可能耗时较长(2026-10-17):模态提示"正在入库中",结束后自动关闭
            val dlg = showBlockingLoading("正在入库中，请稍候…")
            lifecycleScope.launch {
                try {
                    val r = Api.post("/admin/api/order-process/ship", mapOf("packageId" to packageId)).asJsonObject
                    toast(if (r.optBoolean("alreadyShipped")) "该包裹已入库过" else "入库成功")
                    markChanged()
                    loadDetail()
                } catch (e: Exception) {
                    handleError(e)
                } finally {
                    runCatching { dlg.dismiss() }
                }
            }
        }
        // 二次确认(2026-11-09):所有入库操作统一弹窗确认(原仅商品数量>1时确认)
        val confirmAndDoShip = {
            showStyledConfirmDialog(
                title = "入库确认",
                message = "货件 ${p.postingNumber}\n该货件共 $totalQty 件商品,将向 Ozon 确认全部商品为一个货件(不拆分),之后可打印面单。",
                confirmText = "入库",
            ) {
                doShip()
            }
        }
        // 搁置订单二次确认(2026-10-23):已搁置订单先确认再操作(保持搁置标记)
        if (p.isIgnored) {
            showStyledConfirmDialog(
                title = "搁置订单操作确认",
                message = "该订单当前为【已搁置】状态，确认继续入库吗？",
                confirmText = "确认操作",
            ) {
                confirmAndDoShip()
            }
        } else {
            confirmAndDoShip()
        }
    }

    private fun onSubmitShip(p: Pkg) {
        val input = dialogInput(
            hint = "请输入重量（1~50000 g）",
            inputType = InputType.TYPE_CLASS_NUMBER,
        )
        showAppDialog(
            title = "提交发货",
            subtitle = p.postingNumber,
            content = dialogField("包裹重量（g）", input),
            withSoftInput = true,
            actions = listOf(
                DialogAction("取消", DialogButtonStyle.SECONDARY),
                DialogAction("提交发货", autoDismiss = false) { dlg ->
                    val g = input.text.toString().trim().toIntOrNull()
                    if (g == null || g < 1 || g > 50000) {
                        toast("重量须为 1~50000 的整数")
                        return@DialogAction
                    }
                    dlg.dismiss()
                    lifecycleScope.launch {
                        try {
                            val r = Api.post(
                                "/admin/api/order-process/scan-ship/submit",
                                mapOf("packageId" to packageId, "weightG" to g)
                            ).asJsonObject
                            if (!r.optBoolean("canShip")) {
                                toast(r.optString("message", "订单状态不允许提交"))
                                return@launch
                            }
                            try {
                                Api.post("/admin/api/order-process/print-label", mapOf("packageId" to packageId))
                            } catch (_: Exception) {
                            }
                            toast("已交运")
                            markChanged()
                            loadDetail()
                        } catch (e: Exception) {
                            handleError(e)
                        }
                    }
                }
            )
        )
    }

    private fun onLabel(p: Pkg) {
        lifecycleScope.launch {
            try {
                val r = Api.post(
                    "/admin/api/order-process/package-label",
                    mapOf("packageIds" to listOf(packageId))
                ).asJsonObject
                val url = r.optString("url")
                if (url.isBlank()) {
                    toast("面单链接为空")
                    return@launch
                }
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            } catch (e: Exception) {
                handleError(e)
            }
        }
    }

    private fun onSyncLogistics() {
        // 同步物流可能耗时较长(2026-10-18):模态提示"正在同步物流中",至少展示800ms(对齐入库效果)
        runWithBlockingLoading("正在同步物流，请稍候…") {
            try {
                val r = Api.post(
                    "/admin/api/order-process/sync-package-purchase-logistics",
                    mapOf("packageId" to packageId)
                ).asJsonObject
                val arr = r.get("results")
                val n = if (arr != null && arr.isJsonArray) arr.asJsonArray.size() else 0
                toast("已同步 $n 个采购单物流")
                markChanged()
                loadDetail()
            } catch (e: Exception) {
                handleError(e)
            }
        }
    }

    // ── 辅助 ──
    private fun markChanged() {
        setResult(RESULT_OK)
    }

    /**
     * 模态等待弹窗并执行网络操作（2026-10-18）：
     * 保证弹窗至少展示 minShowMs(默认800ms)，避免同步物流/设置库存等
     * 快速接口一闪而过用户看不到"处理中"；结束后自动关闭弹窗。调用方在 block 内自行 try/catch。
     */
    private fun runWithBlockingLoading(message: String, minShowMs: Long = 800, block: suspend () -> Unit) {
        val dlg = showBlockingLoading(message)
        lifecycleScope.launch {
            val start = System.currentTimeMillis()
            try {
                block()
            } finally {
                val remain = minShowMs - (System.currentTimeMillis() - start)
                if (remain > 0) delay(remain)
                runCatching { dlg.dismiss() }
            }
        }
    }

    private fun dp(v: Number): Int = (v.toFloat() * resources.displayMetrics.density).toInt()

    /** 统一的复制小标签：浅底圆角 + 大点击区域，避免相邻按钮误触 */
    /** 打开 Ozon 商品详情：优先自定义 deep link 直达 App 商品页，未安装时回退浏览器 */
    private fun openOzonProduct(productId: String) {
        // ozon://product/<id> 是 Ozon 官方 deep link，直接进 App 商品页，避免 https 链接在 App 内网页↔App 之间循环跳转
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("ozon://product/$productId")))
            return
        } catch (_: Exception) {
            // 未安装 Ozon APP 或无法处理该 scheme，继续走浏览器兜底
        }
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://www.ozon.ru/product/$productId/")))
        } catch (_: Exception) {
            Toast.makeText(this, "无法打开商品链接", Toast.LENGTH_SHORT).show()
        }
    }

    private fun copyChip(label: String, bgColor: Int, textColor: Int = Color.parseColor(COLOR_PRIMARY), onClick: () -> Unit): TextView {
        return TextView(this).apply {
            text = label
            setTextColor(textColor)
            textSize = 11f
            setRoundedBg(bgColor, 6f)
            setPadding(dp(12), dp(6), dp(12), dp(6))
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                leftMargin = dp(8)
            }
            setOnClickListener { onClick() }
        }
    }

    /** 仅当 ISO 时间非空时添加信息行(时间链路过早阶段不占行,2026-11-02) */
    private fun addTimeRowIf(container: LinearLayout, key: String, iso: String?) {
        if (!iso.isNullOrBlank()) addInfoRow(container, key, fmtTimeWithWeekday(iso))
    }

    private fun addInfoRow(container: LinearLayout, key: String, value: CharSequence) {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = 4 }
        }
        val k = TextView(this).apply {
            text = key
            setTextColor(Color.parseColor(COLOR_MUTE))
            textSize = 11f
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            // 固定宽度（120dp），保证各行的信息值左边界对齐
            layoutParams = LinearLayout.LayoutParams(dp(120), ViewGroup.LayoutParams.WRAP_CONTENT)
        }
        row.addView(k)
        val v = TextView(this).apply {
            text = value
            setTextColor(Color.parseColor(COLOR_TEXT))
            textSize = 11f
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                leftMargin = dp(8)
            }
        }
        row.addView(v)
        container.addView(row)
    }

    private fun addProfitCell(container: LinearLayout, key: String, value: String, color: Int) {
        val cell = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val k = TextView(this).apply {
            text = key
            setTextColor(Color.parseColor(COLOR_MUTE))
            textSize = 10f
            gravity = Gravity.CENTER
        }
        cell.addView(k)
        val v = TextView(this).apply {
            text = value
            setTextColor(color)
            textSize = 12f
            typeface = android.graphics.Typeface.MONOSPACE
            gravity = Gravity.CENTER
        }
        cell.addView(v)
        container.addView(cell)
    }

    private fun mutedText(text: String): TextView {
        return TextView(this).apply {
            this.text = text
            setTextColor(Color.parseColor(COLOR_MUTE))
            textSize = 11f
            setPadding(0, 6, 0, 0)
        }
    }

    private fun opTagInfo(p: Pkg): Pair<String, String> {
        if (p.isReturned) return "已退货" to COLOR_ERR
        return when (p.operateStatus) {
            "wait_process" -> "待采购" to COLOR_WARN
            "wait_stock" -> "待入库" to COLOR_PRIMARY
            "wait_stick" -> "待打单" to COLOR_PRIMARY
            "wait_dispatch" -> "待发运" to COLOR_PRIMARY
            "dispatching" -> "交运中" to COLOR_PRIMARY
            "delivering" -> "集运中" to COLOR_OK
            "signed" -> "已签收" to COLOR_OK
            "settled" -> "已成功" to COLOR_OK
            "returned" -> "已退货" to COLOR_ERR
            "cancelled" -> "已取消" to COLOR_ERR
            else -> (p.operateStatus ?: "—") to COLOR_MUTE
        }
    }

    private fun softBgOf(color: String): String = when (color) {
        COLOR_PRIMARY -> "#eef4ff"
        COLOR_WARN -> "#fff7e6"
        COLOR_OK -> "#e8ffea"
        COLOR_ERR -> "#ffece8"
        else -> "#f2f3f5"
    }

    private fun isQcPosting(sn: String?): Boolean {
        val s = sn ?: ""
        return s.startsWith("02131") || s.startsWith("024785")
    }

    private fun ozonStatusText(p: Pkg): String {
        val s = p.ozonStatus
        val label = OZON_LABELS[s] ?: s ?: "—"
        return if (p.substatus.isNullOrBlank()) label else "$label · ${p.substatus}"
    }

    private fun profitLabelOf(p: Pkg): String {
        val pr = p.profit ?: return "利润"
        if (pr.cancelled == true) return "利润"
        return if (pr.estimated == false) "利润实" else "预估利润"
    }

    private fun profitColorOf(v: Double?): Int {
        if (v == null) return Color.parseColor(COLOR_MUTE)
        return if (v > 0) Color.parseColor(COLOR_OK) else if (v < 0) Color.parseColor(COLOR_ERR) else Color.parseColor(COLOR_MUTE)
    }

    // 后端 profitRateCost/profitRateSale 已是百分数(如 42.5 表示 42.5%),直接加 %,勿再乘 100
    private fun formatRate(v: Double): String = "${String.format(Locale.US, "%.1f", v)}%"

    private fun returnStateText(p: Pkg): String {
        return RETURN_STATE_LABELS[p.returnState] ?: p.returnStateName ?: p.returnState ?: "退货中"
    }

    private fun cancelReasonText(p: Pkg): String {
        // 2026-11-16:优先用后端翻译的中文(覆盖全部俄文原因,与 web 一致),回退本地 ID 映射,最后回退原文
        return p.cancelReasonCn?.takeIf { it.isNotBlank() }
            ?: CANCEL_REASON_LABELS[p.cancelReasonId]
            ?: p.cancelReason ?: ""
    }

    private fun poStatusLabel(s: String?): String = when (s) {
        "wait_pay" -> "待付款"
        "wait_send" -> "待发货"
        "shipped" -> "已发货"
        "part_shipped" -> "部分发货"
        "signed" -> "已签收"
        "finished" -> "已完成"
        "closed" -> "已关闭"
        else -> s ?: "—"
    }

    private fun unitCostOf(it: com.yochylin.scanner.model.PkgItem, links: List<PurchaseLink>): Double? {
        // 简化：按采购链接商品数均摊总额到该商品（若只有一种商品则全额）
        val alloc = links.sumOf { l -> l.allocatedAmount ?: 0.0 }
        if (alloc <= 0) return null
        val totalQty = links.sumOf { l ->
            (l.items ?: emptyList()).sumOf { it.number ?: it.num ?: 1.0 }
        }
        val qty = it.quantity ?: 0.0
        if (totalQty <= 0 || qty <= 0) return null
        return Math.round((alloc / totalQty) * 100) / 100.0
    }

    private fun copyText(text: String, label: String) {
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText(label, text))
        toast("$label 已复制")
    }

    private fun handleError(e: Exception) {
        if (e is ApiException && e.code == 401) {
            toast("登录已过期,请重新登录")
            goLogin()
        } else {
            toast(e.message ?: "操作失败")
        }
    }

    private fun goLogin() {
        startActivity(Intent(this, LoginActivity::class.java))
        finish()
    }

    private fun toast(msg: String) {
        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()
    }

    companion object {
        private val OZON_LABELS = mapOf(
            "awaiting_packaging" to "待打包",
            "awaiting_registration" to "待交运",
            "awaiting_deliver" to "运输中",
            "delivering" to "派送中",
            "delivered" to "已送达",
            "cancelled" to "已取消",
            "not_accepted" to "未揽收",
            "returned_to_seller" to "已退回",
            "partial_delivered" to "部分送达",
            "driver_pickup" to "司机已揽收",
            "at_warehouse" to "已到仓",
        )

        private val RETURN_STATE_LABELS = mapOf(
            "Utilized" to "已销毁",
            "UtilizedByOzon" to "Ozon销毁",
            "Utilizing" to "销毁中",
            "ArrivedAtWarehouse" to "已到退货仓",
            "MoneyReturned" to "已退款",
            "MoneyReturning" to "退款中",
            "WaitingShipment" to "待寄回",
            "Shipping" to "退货运输中",
            "ReturnedToSeller" to "已退回卖家",
        )

        private val CANCEL_REASON_LABELS = mapOf(
            992 to "Ozon质检单",
            994 to "Ozon质检单",
            79 to "客户拒收:商品不合适",
            578 to "客户拒收:商品不合适",
            505 to "客户取消:期限不合适",
            506 to "客户取消:发现更便宜",
            504 to "客户取消",
            508 to "客户取消",
            710 to "客户取消",
            502 to "客户取消",
            503 to "客户取消",
            537 to "客户未取货",
            665 to "客户未取货",
            686 to "卖家未按时发货",
            402 to "卖家取消:其他",
            586 to "客户拒收:错发商品",
            20 to "客户拒收:缺件",
            512 to "无法送达",
            533 to "无法送达",
            937 to "无法送达",
            587 to "客户拒收:对商品质量不满意",
            984 to "客户拒收:对商品质量不满意",
            678 to "不符合承运商要求",
            940 to "货件未通过海关清关",
            684 to "买家未提供护照数据",
            359 to "您未按时发货", // 2026-11-16 补充(此前缺失,导致 42123311-0141-1 显示俄文)
        )
    }
}