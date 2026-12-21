package com.yochylin.scanner

/**
 * 后端服务地址单一数据源：统一管理公网域名、内网 IP 与端口，
 * 供 Api、NetworkDetector、MainShellActivity、OrderListFragment 共用，避免多处硬编码失步。
 */
object ServerConfig {
    const val HOST = "yochylin.com"
    const val HTTPS_PORT = 17443
    const val BASE_URL = "https://$HOST:$HTTPS_PORT"

    const val INTRANET_HOST = "192.168.31.212"
    const val INTRANET_PORT = HTTPS_PORT
    const val INTRANET_HTTP_PORT = 3001

    /** 内网 HTTP 下载地址（供不走自定义 DNS 的系统 DownloadManager 使用） */
    fun intranetDownloadUrl(fileName: String): String =
        "http://$INTRANET_HOST:$INTRANET_HTTP_PORT/miniapp/$fileName"

    /** 判断指定 host 是否为自家后端域名（用于鉴权头隔离与自定义 DNS 覆盖） */
    fun isOwnHost(hostname: String?): Boolean =
        hostname != null && hostname.equals(HOST, ignoreCase = true)
}
