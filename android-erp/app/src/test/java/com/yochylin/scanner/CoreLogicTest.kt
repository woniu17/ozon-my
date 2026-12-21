package com.yochylin.scanner

import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.yochylin.scanner.api.Api
import com.yochylin.scanner.api.optBoolean
import com.yochylin.scanner.api.optDouble
import com.yochylin.scanner.api.optInt
import com.yochylin.scanner.api.optLong
import com.yochylin.scanner.api.optString
import com.yochylin.scanner.model.PoPackage
import com.yochylin.scanner.model.PurchaseLink
import com.yochylin.scanner.model.packageCount
import com.yochylin.scanner.model.packagesDisplay
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateNotYetValidException
import javax.net.ssl.SSLHandshakeException

class CoreLogicTest {

    @Test
    fun serverConfig_isOwnHost_isolatesThirdPartyDomains() {
        assertTrue(ServerConfig.isOwnHost("yochylin.com"))
        assertTrue(ServerConfig.isOwnHost("YOCHYLIN.COM"))
        assertFalse(ServerConfig.isOwnHost("cdn1.ozone.ru"))
        assertFalse(ServerConfig.isOwnHost("img.alicdn.com"))
        assertFalse(ServerConfig.isOwnHost("evil-yochylin.com"))
        assertFalse(ServerConfig.isOwnHost(null))
    }

    @Test
    fun serverConfig_intranetDownloadUrl_formatsCorrectly() {
        assertEquals(
            "http://192.168.31.212:3001/miniapp/scanner-ship.apk",
            ServerConfig.intranetDownloadUrl("scanner-ship.apk")
        )
    }

    @Test
    fun jsonOptExtensions_handleNullAndMalformedValuesSafely() {
        val obj = JsonObject().apply {
            addProperty("str", "hello")
            add("nullVal", JsonNull.INSTANCE)
            addProperty("boolVal", true)
            addProperty("intVal", 42)
            addProperty("longVal", 1234567890123L)
            addProperty("doubleVal", 19.85)
            addProperty("badNum", "not-a-number")
        }
        assertEquals("hello", obj.optString("str"))
        assertEquals("fallback", obj.optString("missing", "fallback"))
        assertEquals("fallback", obj.optString("nullVal", "fallback"))
        assertTrue(obj.optBoolean("boolVal"))
        assertFalse(obj.optBoolean("missing"))
        assertEquals(42, obj.optInt("intVal"))
        assertEquals(-1, obj.optInt("badNum", -1))
        assertEquals(1234567890123L, obj.optLong("longVal"))
        assertEquals(19.85, obj.optDouble("doubleVal"), 0.0001)
        assertEquals(0.0, obj.optDouble("badNum"), 0.0001)
    }

    @Test
    fun purchaseLink_multiPackageDisplay_excludesMainTrackingNo() {
        val link = PurchaseLink(
            poLogisticsNo = "MAIN001",
            poPackages = listOf(
                PoPackage("圆通", "MAIN001"),
                PoPackage("中通", "SUB002"),
                PoPackage("韵达", "SUB003"),
                PoPackage("空", "  "),
            )
        )
        assertEquals(3, link.packageCount)
        assertEquals("SUB002 / SUB003", link.packagesDisplay)
    }

    @Test
    fun purchaseLink_singlePackage_returnsNullPackagesDisplay() {
        val link = PurchaseLink(
            poLogisticsNo = "MAIN001",
            poPackages = listOf(PoPackage("圆通", "MAIN001"))
        )
        assertEquals(1, link.packageCount)
        assertNull(link.packagesDisplay)
    }

    @Test
    fun api_friendlySslMessage_translatesCertErrors() {
        val expired = SSLHandshakeException("Chain validation failed").apply {
            initCause(CertificateExpiredException("expired"))
        }
        assertTrue(Api.friendlySslMessage(expired)!!.contains("已过期"))

        val notYetValid = SSLHandshakeException("Chain validation failed").apply {
            initCause(CertificateNotYetValidException("future"))
        }
        assertTrue(Api.friendlySslMessage(notYetValid)!!.contains("尚未生效"))

        val chainOnly = SSLHandshakeException("Chain validation failed")
        assertTrue(Api.friendlySslMessage(chainOnly)!!.contains("校验失败"))

        assertNull(Api.friendlySslMessage(IOException("timeout")))
    }

    @Test
    fun api_certExpiryWarningMessage_warnsWithinSevenDays() {
        val dayMs = 86_400_000L
        val now = 1_800_000_000_000L
        // 超过 7 天不提醒
        assertNull(Api.certExpiryWarningMessage(nowMs = now, notAfterMs = now + 8 * dayMs))
        // 剩余 5 天提醒
        val fiveDaysMsg = Api.certExpiryWarningMessage(nowMs = now, notAfterMs = now + 5 * dayMs)
        assertNotNull(fiveDaysMsg)
        assertTrue(fiveDaysMsg!!.contains("剩余 5 天"))
        // 不足 1 天提醒
        val hoursMsg = Api.certExpiryWarningMessage(nowMs = now, notAfterMs = now + 6 * 3_600_000L)
        assertNotNull(hoursMsg)
        assertTrue(hoursMsg!!.contains("不足 1 天"))
        // 已过期提醒
        val expiredMsg = Api.certExpiryWarningMessage(nowMs = now, notAfterMs = now - 1_000L)
        assertNotNull(expiredMsg)
        assertTrue(expiredMsg!!.contains("已于"))
    }
}
