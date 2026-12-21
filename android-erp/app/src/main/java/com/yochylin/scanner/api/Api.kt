package com.yochylin.scanner.api

import com.google.gson.Gson
import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.yochylin.scanner.NetworkDetector
import com.yochylin.scanner.ServerConfig
import com.yochylin.scanner.Session
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Dns
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.IOException
import java.net.InetAddress
import java.net.URLEncoder
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateNotYetValidException
import java.security.cert.X509Certificate
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLHandshakeException

/** 业务错误（envelope ok:false 或非 2xx），message 可直接展示给用户 */
class ApiException(val code: Int, message: String) : IOException(message)

// ── Gson JsonObject 兼容 org.json 风格的 opt 读取（缺失/JsonNull/类型不符时返回默认值）──

fun JsonObject.optString(key: String, default: String = ""): String {
    val el = get(key) ?: return default
    if (el.isJsonNull) return default
    return try {
        el.asString
    } catch (e: Exception) {
        default
    }
}

fun JsonObject.optBoolean(key: String, default: Boolean = false): Boolean {
    val el = get(key) ?: return default
    if (el.isJsonNull) return default
    return try {
        el.asBoolean
    } catch (e: Exception) {
        default
    }
}

fun JsonObject.optInt(key: String, default: Int = 0): Int {
    val el = get(key) ?: return default
    if (el.isJsonNull) return default
    return try {
        el.asInt
    } catch (e: Exception) {
        default
    }
}

fun JsonObject.optLong(key: String, default: Long = 0L): Long {
    val el = get(key) ?: return default
    if (el.isJsonNull) return default
    return try {
        el.asLong
    } catch (e: Exception) {
        default
    }
}

fun JsonObject.optDouble(key: String, default: Double = 0.0): Double {
    val el = get(key) ?: return default
    if (el.isJsonNull) return default
    return try {
        el.asDouble
    } catch (e: Exception) {
        default
    }
}

object Api {
    /** 统一使用公网域名 HTTPS；内网时通过自定义 DNS 将域名解析到内网服务器（2026-11-07），
     *  URL/证书校验不变，仅连接目标 IP 切换，消除两套 BASE_URL。 */
    val BASE_URL: String
        get() = ServerConfig.BASE_URL

    @PublishedApi
    internal val gson = Gson()

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    /**
     * 内网域名解析覆盖：仅在内网模式时把自家域名解析到内网 IP，
     * 其余域名/公网场景走系统 DNS。OkHttp 每次建连时读取当前 useIntranet，
     * 网络模式切换后无需重建 client。
     */
    private val customDns = object : Dns {
        override fun lookup(hostname: String): List<InetAddress> =
            if (ServerConfig.isOwnHost(hostname) && Session.useIntranet) {
                listOf(InetAddress.getByName(ServerConfig.INTRANET_HOST))
            } else {
                Dns.SYSTEM.lookup(hostname)
            }
    }

    /** 最近一次与自家后端握手获取到的服务端叶证书过期时间戳（毫秒），用于临期提前提醒 */
    @Volatile
    var serverCertNotAfterMs: Long = 0L
        private set

    /** 证书临期提醒阈值（天） */
    const val CERT_WARN_DAYS = 7

    /** 全局 OkHttpClient（含自定义 DNS 与鉴权拦截器），供请求/WebSocket/Coil 图片共用 */
    val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .dns(customDns)
            .addInterceptor { chain ->
                val original = chain.request()
                val isOwnHost = ServerConfig.isOwnHost(original.url.host)
                val builder = original.newBuilder()
                // 安全隔离：仅向自家后端域名携带 Authorization，避免 Coil 加载外部 CDN 商品图时泄露 JWT
                if (isOwnHost) {
                    val token = Session.token
                    if (!token.isNullOrBlank()) {
                        builder.header("Authorization", "Bearer $token")
                    }
                }
                val response = chain.proceed(builder.build())
                // 滑动续期 + 记录服务端叶证书过期时间：仅针对自家后端域名
                if (isOwnHost) {
                    val leafCert = response.handshake?.peerCertificates?.firstOrNull() as? X509Certificate
                    if (leafCert != null) {
                        serverCertNotAfterMs = leafCert.notAfter.time
                    }
                    val refreshed = response.header("X-Refreshed-Token")
                        ?: response.header("x-refreshed-token")
                    if (!refreshed.isNullOrBlank()) {
                        Session.token = refreshed
                    }
                }
                response
            }
            .build()
    }

    /** WebSocket 专用 client：长连接不设读超时，25s 心跳保活（与后端 30s ping 配合防代理断连） */
    private val pushWsClient: OkHttpClient by lazy {
        client.newBuilder()
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(25, TimeUnit.SECONDS)
            .build()
    }

    /** WebSocket 推送端点 URL（http→ws / https→wss） */
    val pushWsUrl: String
        get() {
            val base = BASE_URL
            val wsBase = if (base.startsWith("https")) {
                base.replaceFirst("https", "wss")
            } else {
                base.replaceFirst("http", "ws")
            }
            return wsBase + "/admin/api/push/ws"
        }

    // ── 内网熔断（2026-10-30）：内网请求连续失败达到阈值时自动回退公网，
    //    避免离开内网环境后一直请求不可达的内网地址 ──

    /** 连续网络级失败计数（仅自动模式+内网时累计；成功/服务端已响应即清零） */
    private val consecutiveNetFailures = AtomicInteger(0)

    /** 内网请求连续失败达到该次数后，自动回退公网 */
    private const val NET_FAILURE_FALLBACK_THRESHOLD = 3

    /** 网络级失败（连接不上/超时）时计数；达到阈值后回退公网 */
    private fun onNetworkFailure() {
        if (Session.networkMode != Session.MODE_AUTO || !Session.useIntranet) return
        if (consecutiveNetFailures.incrementAndGet() >= NET_FAILURE_FALLBACK_THRESHOLD) {
            consecutiveNetFailures.set(0)
            NetworkDetector.fallbackToPublic()
        }
    }

    /** 请求成功（或服务端已响应，含业务错误/HTTP错误）时清零熔断计数 */
    private fun resetNetworkFailures() {
        consecutiveNetFailures.set(0)
    }

    /**
     * 建立推送 WebSocket 连接（长连接，实时接收服务端推送事件）。
     * 认证由全局拦截器自动携带 Bearer token；连接/消息/断开均由 [listener] 回调驱动。
     */
    fun connectPushWebSocket(listener: WebSocketListener): WebSocket {
        val request = Request.Builder().url(pushWsUrl).build()
        return pushWsClient.newWebSocket(request, listener)
    }

    /** GET 请求，params 拼为 query string（跳过空值） */
    suspend fun get(path: String, params: Map<String, Any?>? = null): JsonElement {
        val url = buildUrl(path, params)
        return callRaw(url, "GET", null)
    }

    /** POST 请求，body 序列化为 JSON */
    suspend fun post(path: String, body: Any? = null): JsonElement {
        return callRaw(BASE_URL + path, "POST", body)
    }

    /** PUT 请求，body 序列化为 JSON */
    suspend fun put(path: String, body: Any? = null): JsonElement {
        return callRaw(BASE_URL + path, "PUT", body)
    }

    private suspend fun callRaw(url: String, method: String, body: Any?): JsonElement =
        withContext(Dispatchers.IO) {
            val requestBody = body?.let { gson.toJson(it).toRequestBody(jsonMedia) }
            val request = Request.Builder()
                .url(url)
                .method(method.uppercase(), requestBody)
                .build()

            val response = try {
                client.newCall(request).execute()
            } catch (e: IOException) {
                onNetworkFailure()
                val sslMsg = friendlySslMessage(e)
                if (sslMsg != null) {
                    throw ApiException(0, sslMsg)
                }
                throw e
            }

            response.use {
                val text = it.body?.string() ?: ""

                if (it.code == 401) {
                    Session.clear()
                    throw ApiException(401, "登录已过期,请重新登录")
                }
                if (!it.isSuccessful) {
                    resetNetworkFailures()
                    throw ApiException(it.code, parseError(text, it.code))
                }

                val root = try {
                    JsonParser.parseString(text)
                } catch (e: Exception) {
                    null
                }
                if (root != null && root.isJsonObject) {
                    val obj = root.asJsonObject
                    if (obj.has("ok")) {
                        if (obj.get("ok").asBoolean) {
                            resetNetworkFailures()
                            return@withContext obj.get("data") ?: JsonObject()
                        } else {
                            resetNetworkFailures()
                            throw ApiException(it.code, obj.optString("message", "请求失败"))
                        }
                    }
                }
                resetNetworkFailures()
                root ?: JsonObject()
            }
        }

    private fun buildUrl(path: String, params: Map<String, Any?>?): String {
        if (params.isNullOrEmpty()) return BASE_URL + path
        val sb = StringBuilder(BASE_URL + path).append('?')
        var first = true
        for ((k, v) in params) {
            if (v == null || v.toString().isEmpty()) continue
            if (!first) sb.append('&')
            first = false
            sb.append(URLEncoder.encode(k, "UTF-8"))
                .append('=')
                .append(URLEncoder.encode(v.toString(), "UTF-8"))
        }
        return sb.toString()
    }

    private fun parseError(text: String, code: Int): String {
        return try {
            val obj = JsonParser.parseString(text).asJsonObject
            obj.optString("message", obj.optString("error", "请求失败 ($code)"))
        } catch (e: Exception) {
            "请求失败 ($code)"
        }
    }

    /**
     * 检查服务端证书是否临期（默认 <= 7 天），返回可直接展示给用户的提醒文案；无需提醒时返回 null。
     */
    fun certExpiryWarningMessage(
        nowMs: Long = System.currentTimeMillis(),
        notAfterMs: Long = serverCertNotAfterMs,
    ): String? {
        if (notAfterMs <= 0L) return null
        val diffMs = notAfterMs - nowMs
        val dayMs = 86_400_000L
        if (diffMs > CERT_WARN_DAYS * dayMs) return null
        val expireStr = SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("Asia/Shanghai")
        }.format(Date(notAfterMs))
        if (diffMs <= 0L) {
            return "服务器 SSL 证书已于 $expireStr 过期，请及时续签并同步到内网服务器。"
        }
        val remainText = if (diffMs < dayMs) {
            "不足 1 天"
        } else {
            val days = ((diffMs + dayMs - 1) / dayMs).toInt()
            "剩余 $days 天"
        }
        return "服务器 SSL 证书将于 $expireStr 过期（$remainText），请及时用 certbot 续签并同步到内网服务器。"
    }

    /**
     * 将 OkHttp/TLS 证书握手异常翻译为可读的中文提示；非证书/SSL 异常返回 null。
     */
    fun friendlySslMessage(error: Throwable): String? {
        var cur: Throwable? = error
        var depth = 0
        var hasSslOrChainError = false
        while (cur != null && depth < 10) {
            when (cur) {
                is CertificateExpiredException ->
                    return "服务器 SSL 证书已过期，请用 certbot 续签并同步到内网服务器"
                is CertificateNotYetValidException ->
                    return "服务器 SSL 证书尚未生效，请检查手机系统时间或服务端证书"
                is SSLHandshakeException, is CertPathValidatorException ->
                    hasSslOrChainError = true
            }
            val msg = cur.message
            if (!msg.isNullOrBlank() &&
                (msg.contains("Chain validation failed", ignoreCase = true) ||
                    msg.contains("CertPathValidatorException", ignoreCase = true) ||
                    msg.contains("CertificateExpiredException", ignoreCase = true))
            ) {
                hasSslOrChainError = true
            }
            cur = cur.cause
            depth++
        }
        return if (hasSslOrChainError) {
            "服务器 SSL 证书校验失败（可能已过期或手机系统时间异常），请检查服务端证书"
        } else {
            null
        }
    }

    inline fun <reified T> parse(element: JsonElement): T = gson.fromJson(element, T::class.java)
}