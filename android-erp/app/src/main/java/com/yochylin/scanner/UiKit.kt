package com.yochylin.scanner

import android.app.Dialog
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.InputType
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.Window
import android.view.WindowManager
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView

/**
 * 全局设计规范（2026-12 风格统一）：所有页面/弹窗/适配器统一从这里取色，
 * 与 res/values/colors.xml 保持一一对应，禁止再写散落的十六进制颜色。
 */
object UiColors {
    const val PRIMARY = 0xFF165DFF.toInt()
    const val PRIMARY_BG = 0xFFEEF4FF.toInt()
    const val PRIMARY_LIGHT = 0xFF5B8CFF.toInt()

    const val PAGE_BG = 0xFFF4F6F9.toInt()
    const val CARD_BG = 0xFFFFFFFF.toInt()
    const val CARD_BORDER = 0xFFEEF0F3.toInt()
    const val DIVIDER = 0xFFEEF0F3.toInt()

    /** 弹窗内容区/输入框底色 */
    const val FILL = 0xFFF7F8FA.toInt()
    /** 灰色按钮/标签底色 */
    const val NEUTRAL_BG = 0xFFF2F3F5.toInt()
    /** 输入框描边/分隔 */
    const val BORDER = 0xFFE5E6EB.toInt()

    const val TEXT_PRIMARY = 0xFF1D2129.toInt()
    const val TEXT_SECONDARY = 0xFF4E5969.toInt()
    const val TEXT_MUTED = 0xFF86909C.toInt()
    const val TEXT_PLACEHOLDER = 0xFFC9CDD4.toInt()

    const val SUCCESS = 0xFF00B42A.toInt()
    const val SUCCESS_BG = 0xFFE8FFEA.toInt()
    const val SUCCESS_DARK = 0xFF0B7A2D.toInt()
    const val WARNING = 0xFFD97706.toInt()
    const val WARNING_BG = 0xFFFFF7E6.toInt()
    const val WARNING_DARK = 0xFFB45309.toInt()
    const val DANGER = 0xFFF53F3F.toInt()
    const val DANGER_BG = 0xFFFFECE8.toInt()
    const val PURPLE = 0xFF7D4DD3.toInt()
    const val PURPLE_BG = 0xFFF5EFFF.toInt()
}

/** 弹窗统一尺寸规范 */
object UiDialogSpec {
    const val WIDTH_RATIO = 0.90f
    const val RADIUS_DP = 16
    const val PADDING_DP = 20
    const val SECTION_GAP_DP = 16
    const val TITLE_SP = 17f
    const val SUBTITLE_SP = 12f
    const val BODY_SP = 13f
    const val BUTTON_SP = 14f
    const val BUTTON_RADIUS_DP = 9f
}

internal fun Context.dpPx(v: Int): Int = (v * resources.displayMetrics.density + 0.5f).toInt()

/** 弹窗按钮样式 */
enum class DialogButtonStyle {
    /** 主按钮：品牌蓝底白字 */
    PRIMARY,
    /** 次按钮：灰底深灰字（取消） */
    SECONDARY,
    /** 危险主按钮：红底白字（删除/撤销等不可逆操作） */
    DANGER,
    /** 危险弱按钮：浅红底红字（清除等，放左侧） */
    DANGER_SOFT,
}

/**
 * 弹窗按钮定义。
 * @param autoDismiss 点击后是否自动关闭（表单校验失败需保持弹窗时设为 false，在 onClick 中自行 dismiss）
 */
class DialogAction(
    val text: String,
    val style: DialogButtonStyle = DialogButtonStyle.PRIMARY,
    val autoDismiss: Boolean = true,
    val onClick: ((Dialog) -> Unit)? = null,
)

/** 统一按钮视图（弹窗/页面内按钮共用） */
fun Context.buildStyledButton(text: String, style: DialogButtonStyle): TextView = TextView(this).apply {
    this.text = text
    textSize = UiDialogSpec.BUTTON_SP
    gravity = Gravity.CENTER
    when (style) {
        DialogButtonStyle.PRIMARY -> {
            setTextColor(Color.WHITE)
            setTypeface(null, Typeface.BOLD)
            setPadding(dpPx(26), dpPx(9), dpPx(26), dpPx(9))
            setRoundedBg(UiColors.PRIMARY, UiDialogSpec.BUTTON_RADIUS_DP)
        }
        DialogButtonStyle.DANGER -> {
            setTextColor(Color.WHITE)
            setTypeface(null, Typeface.BOLD)
            setPadding(dpPx(26), dpPx(9), dpPx(26), dpPx(9))
            setRoundedBg(UiColors.DANGER, UiDialogSpec.BUTTON_RADIUS_DP)
        }
        DialogButtonStyle.SECONDARY -> {
            setTextColor(UiColors.TEXT_SECONDARY)
            setPadding(dpPx(22), dpPx(9), dpPx(22), dpPx(9))
            setRoundedBg(UiColors.NEUTRAL_BG, UiDialogSpec.BUTTON_RADIUS_DP)
        }
        DialogButtonStyle.DANGER_SOFT -> {
            textSize = 13f
            setTextColor(UiColors.DANGER)
            setPadding(dpPx(16), dpPx(9), dpPx(16), dpPx(9))
            setRoundedBg(UiColors.DANGER_BG, UiDialogSpec.BUTTON_RADIUS_DP)
        }
    }
}

/** 弹窗内小标签（分区标题） */
fun Context.dialogLabel(text: String): TextView = TextView(this).apply {
    this.text = text
    textSize = UiDialogSpec.SUBTITLE_SP
    setTextColor(UiColors.TEXT_MUTED)
}

/** 弹窗内统一风格输入框（浅灰底 + 细描边 + 10dp 圆角） */
fun Context.dialogInput(
    hint: String = "",
    initial: String? = null,
    inputType: Int = InputType.TYPE_CLASS_TEXT,
    singleLine: Boolean = true,
): EditText = EditText(this).apply {
    this.hint = hint
    textSize = 14f
    setTextColor(UiColors.TEXT_PRIMARY)
    setHintTextColor(UiColors.TEXT_PLACEHOLDER)
    setText(initial ?: "")
    this.inputType = inputType
    if (singleLine) setSingleLine(true) else {
        isSingleLine = false
        minLines = 2
        gravity = Gravity.TOP or Gravity.START
    }
    setPadding(dpPx(14), dpPx(10), dpPx(14), dpPx(10))
    background = GradientDrawable().apply {
        setColor(UiColors.FILL)
        cornerRadius = dpPx(10).toFloat()
        setStroke(dpPx(1), UiColors.BORDER)
    }
}

/** 弹窗表单纵向容器：子项之间统一 gap 间距 */
fun Context.dialogForm(vararg children: View, gapDp: Int = 10): LinearLayout = LinearLayout(this).apply {
    orientation = LinearLayout.VERTICAL
    children.forEachIndexed { i, child ->
        addView(child, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { if (i > 0) topMargin = dpPx(gapDp) })
    }
}

/** 带标签的输入行：「标签」+ 输入框 */
fun Context.dialogField(label: String, input: View): LinearLayout = LinearLayout(this).apply {
    orientation = LinearLayout.VERTICAL
    addView(dialogLabel(label))
    addView(input, LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply { topMargin = dpPx(6) })
}

/**
 * 统一风格弹窗骨架（所有业务弹窗的唯一入口）：
 * 90% 宽 · 16dp 圆角白卡片 · 17sp 加粗标题 · 可选副标题/正文(浅灰圆角区)/自定义内容(超高自动滚动)
 * · 右下按钮组（次按钮在左、主按钮在右）· 可选左侧危险弱按钮。
 *
 * @return 已 show 的 Dialog（表单类弹窗可在按钮回调里按需 dismiss）
 */
fun Context.showAppDialog(
    title: String,
    subtitle: CharSequence? = null,
    message: CharSequence? = null,
    content: View? = null,
    actions: List<DialogAction> = listOf(DialogAction("知道了")),
    leftAction: DialogAction? = null,
    cancelable: Boolean = true,
    maxContentHeightRatio: Float = 0.6f,
    withSoftInput: Boolean = false,
    onDismiss: (() -> Unit)? = null,
): Dialog {
    val dialog = Dialog(this)

    val header = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        addView(TextView(this@showAppDialog).apply {
            text = title
            textSize = UiDialogSpec.TITLE_SP
            setTextColor(UiColors.TEXT_PRIMARY)
            setTypeface(null, Typeface.BOLD)
        })
        if (!subtitle.isNullOrBlank()) {
            addView(TextView(this@showAppDialog).apply {
                text = subtitle
                textSize = UiDialogSpec.SUBTITLE_SP
                setTextColor(UiColors.TEXT_MUTED)
                maxLines = 3
                ellipsize = TextUtils.TruncateAt.END
            }, LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dpPx(4) })
        }
    }

    val body = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    if (!message.isNullOrBlank()) {
        body.addView(TextView(this).apply {
            text = message
            textSize = UiDialogSpec.BODY_SP
            setTextColor(UiColors.TEXT_SECONDARY)
            setLineSpacing(dpPx(4).toFloat(), 1f)
            setTextIsSelectable(false)
            background = GradientDrawable().apply {
                setColor(UiColors.FILL)
                cornerRadius = dpPx(10).toFloat()
            }
            setPadding(dpPx(14), dpPx(12), dpPx(14), dpPx(12))
        }, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        ))
    }
    if (content != null) {
        (content.parent as? ViewGroup)?.removeView(content)
        body.addView(content, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { if (body.childCount > 0) topMargin = dpPx(12) })
    }

    val btnRow = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
    }
    fun bind(btn: TextView, action: DialogAction) {
        btn.setOnClickListener {
            if (action.autoDismiss) dialog.dismiss()
            action.onClick?.invoke(dialog)
        }
    }
    if (leftAction != null) {
        val b = buildStyledButton(leftAction.text, leftAction.style)
        bind(b, leftAction)
        btnRow.addView(b)
    }
    btnRow.addView(View(this), LinearLayout.LayoutParams(0, 1, 1f))
    actions.forEachIndexed { i, action ->
        val b = buildStyledButton(action.text, action.style)
        bind(b, action)
        btnRow.addView(b, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { if (i > 0) leftMargin = dpPx(10) })
    }

    val maxBodyHeight = (resources.displayMetrics.heightPixels * maxContentHeightRatio).toInt()
    val bodyScroll = MaxHeightScrollView(this, maxBodyHeight).apply {
        isFillViewport = false
        isVerticalScrollBarEnabled = false
        addView(body)
    }

    val root = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        val p = dpPx(UiDialogSpec.PADDING_DP)
        setPadding(p, p, p, p)
        addView(header)
        if (body.childCount > 0) {
            addView(bodyScroll, LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dpPx(UiDialogSpec.SECTION_GAP_DP) })
        }
        if (actions.isNotEmpty() || leftAction != null) {
            addView(btnRow, LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dpPx(UiDialogSpec.SECTION_GAP_DP) })
        }
    }

    dialog.requestWindowFeature(Window.FEATURE_NO_TITLE)
    dialog.setContentView(root)
    dialog.setCancelable(cancelable)
    dialog.setCanceledOnTouchOutside(cancelable)
    if (onDismiss != null) dialog.setOnDismissListener { onDismiss() }
    dialog.window?.apply {
        setBackgroundDrawable(GradientDrawable().apply {
            setColor(UiColors.CARD_BG)
            cornerRadius = dpPx(UiDialogSpec.RADIUS_DP).toFloat()
        })
        setLayout(
            (resources.displayMetrics.widthPixels * UiDialogSpec.WIDTH_RATIO).toInt(),
            WindowManager.LayoutParams.WRAP_CONTENT
        )
        if (withSoftInput) {
            @Suppress("DEPRECATION")
            setSoftInputMode(
                WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE
                    or WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
            )
        }
    }
    dialog.show()
    return dialog
}

/** 信息提示弹窗（单按钮） */
fun Context.showStyledInfoDialog(
    title: String,
    message: CharSequence?,
    okText: String = "知道了",
    onOk: (() -> Unit)? = null,
): Dialog = showAppDialog(
    title = title,
    message = message,
    actions = listOf(DialogAction(okText) { onOk?.invoke() }),
)

/**
 * 多选列表弹窗：浅灰圆角选项组 + 复选框；可选「全选」左侧按钮。
 * @param checked 初始勾选状态（不会被修改，确认时回调新数组）
 */
fun Context.showStyledMultiChoiceDialog(
    title: String,
    options: List<String>,
    checked: BooleanArray,
    subtitle: String? = null,
    selectAllText: String? = "全选",
    confirmText: String = "确定",
    onConfirm: (BooleanArray) -> Unit,
): Dialog {
    val state = checked.copyOf()
    val boxes = mutableListOf<CheckBox>()
    val group = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = GradientDrawable().apply {
            setColor(UiColors.FILL)
            cornerRadius = dpPx(10).toFloat()
        }
        setPadding(dpPx(6), dpPx(4), dpPx(6), dpPx(4))
    }
    options.forEachIndexed { i, label ->
        val cb = CheckBox(this).apply {
            text = label
            textSize = 14f
            setTextColor(UiColors.TEXT_PRIMARY)
            buttonTintList = ColorStateList(
                arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()),
                intArrayOf(UiColors.PRIMARY, UiColors.TEXT_PLACEHOLDER)
            )
            isChecked = state[i]
            setPadding(dpPx(6), dpPx(8), dpPx(6), dpPx(8))
            setOnCheckedChangeListener { _, isChecked -> state[i] = isChecked }
        }
        boxes += cb
        group.addView(cb, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        ))
    }
    val left = selectAllText?.let {
        DialogAction(it, DialogButtonStyle.SECONDARY, autoDismiss = false) {
            val allOn = state.all { s -> s }
            boxes.forEach { b -> b.isChecked = !allOn }
        }
    }
    return showAppDialog(
        title = title,
        subtitle = subtitle,
        content = group,
        leftAction = left,
        actions = listOf(
            DialogAction("取消", DialogButtonStyle.SECONDARY),
            DialogAction(confirmText) { onConfirm(state.copyOf()) },
        ),
    )
}

/**
 * 统一风格加载弹窗（替代已废弃的系统 ProgressDialog）：
 * 白色圆角卡片 + 品牌色转圈/进度条 + 文案；默认不可取消（防重复提交）。
 */
class AppLoadingDialog internal constructor(
    context: Context,
    message: String,
    title: String?,
    determinate: Boolean,
    cancelable: Boolean,
) {
    private val dialog = Dialog(context)
    private val messageTv: TextView
    private val progressBar: ProgressBar
    private val percentTv: TextView?

    init {
        val c = context
        messageTv = TextView(c).apply {
            text = message
            textSize = 14f
            setTextColor(UiColors.TEXT_SECONDARY)
        }
        progressBar = if (determinate) {
            ProgressBar(c, null, android.R.attr.progressBarStyleHorizontal).apply {
                max = 100
                progress = 0
                progressTintList = ColorStateList.valueOf(UiColors.PRIMARY)
                progressBackgroundTintList = ColorStateList.valueOf(UiColors.NEUTRAL_BG)
            }
        } else {
            ProgressBar(c).apply {
                indeterminateTintList = ColorStateList.valueOf(UiColors.PRIMARY)
            }
        }
        percentTv = if (determinate) TextView(c).apply {
            text = "0%"
            textSize = 12f
            setTextColor(UiColors.TEXT_MUTED)
        } else null

        val root = LinearLayout(c).apply {
            orientation = LinearLayout.VERTICAL
            val p = c.dpPx(UiDialogSpec.PADDING_DP)
            setPadding(p, p, p, p)
            if (!title.isNullOrBlank()) {
                addView(TextView(c).apply {
                    text = title
                    textSize = UiDialogSpec.TITLE_SP
                    setTextColor(UiColors.TEXT_PRIMARY)
                    setTypeface(null, Typeface.BOLD)
                }, LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { bottomMargin = c.dpPx(14) })
            }
            if (determinate) {
                addView(messageTv)
                addView(progressBar, LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = c.dpPx(12) })
                addView(percentTv, LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = c.dpPx(6); gravity = Gravity.END })
            } else {
                addView(LinearLayout(c).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    addView(progressBar, LinearLayout.LayoutParams(c.dpPx(32), c.dpPx(32)))
                    addView(messageTv, LinearLayout.LayoutParams(
                        0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f
                    ).apply { leftMargin = c.dpPx(14) })
                })
            }
        }
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE)
        dialog.setContentView(root)
        dialog.setCancelable(cancelable)
        dialog.setCanceledOnTouchOutside(false)
        dialog.window?.apply {
            setBackgroundDrawable(GradientDrawable().apply {
                setColor(UiColors.CARD_BG)
                cornerRadius = c.dpPx(UiDialogSpec.RADIUS_DP).toFloat()
            })
            val ratio = if (determinate) UiDialogSpec.WIDTH_RATIO else 0.78f
            setLayout((c.resources.displayMetrics.widthPixels * ratio).toInt(), WindowManager.LayoutParams.WRAP_CONTENT)
        }
    }

    val isShowing: Boolean get() = dialog.isShowing

    fun show(): AppLoadingDialog = apply { dialog.show() }

    fun setMessage(message: CharSequence) {
        messageTv.text = message
    }

    /** 设置进度 0~100（仅进度条模式生效） */
    fun setProgress(percent: Int) {
        val p = percent.coerceIn(0, 100)
        progressBar.progress = p
        percentTv?.text = "$p%"
    }

    fun setOnCancelListener(listener: () -> Unit) {
        dialog.setOnCancelListener { listener() }
    }

    fun dismiss() {
        runCatching { if (dialog.isShowing) dialog.dismiss() }
    }
}

/** 模态「正在处理」弹窗：不可取消、防重复提交，结束调用 dismiss() */
fun Context.showBlockingLoading(message: String): AppLoadingDialog =
    AppLoadingDialog(this, message, title = null, determinate = false, cancelable = false).show()

/** 带进度条的加载弹窗（下载等长任务），可选允许返回键取消 */
fun Context.showProgressLoading(title: String, message: String, cancelable: Boolean = false): AppLoadingDialog =
    AppLoadingDialog(this, message, title = title, determinate = true, cancelable = cancelable).show()
