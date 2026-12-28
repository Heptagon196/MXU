package io.github.heptagon196.fgaa

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkFingerprintTest {

    @Test
    fun buildsDeterministicWifiFingerprintAndIgnoresRedactedSsidOrPlaceholderBssid() {
        val subnet = AndroidNetworkFingerprint.ipv4SubnetPrefix(
            byteArrayOf(192.toByte(), 168.toByte(), 1, 42),
            24,
        )
        assertEquals("192.168.1.0/24", subnet)

        val result = AndroidNetworkFingerprint.buildNetworkFingerprint(
            transport = "wifi",
            interfaceName = "wlan0",
            ipv4Subnets = listOf(subnet!!),
            ipv4Gateways = listOf("192.168.1.1"),
            ipv4DnsServers = listOf("192.168.1.1"),
            rawWifiSsid = "<unknown ssid>",
            rawWifiBssid = "02:00:00:00:00:00",
        )

        assertTrue(result.ok)
        assertEquals("wifi", result.transport)
        assertEquals("wifi:wlan0:192.168.1.0/24:gw=192.168.1.1:dns=192.168.1.1", result.fingerprint)
        assertEquals("Wi-Fi (192.168.1.0/24)", result.networkLabel)
        assertNull(result.wifiName)

        val parsed = Json.parseToJsonElement(result.toJsonString()).jsonObject
        assertEquals(true, (parsed["ok"] as? JsonPrimitive)?.booleanOrNull)
        assertEquals("wifi", (parsed["transport"] as? JsonPrimitive)?.contentOrNull)
        assertEquals(
            "wifi:wlan0:192.168.1.0/24:gw=192.168.1.1:dns=192.168.1.1",
            (parsed["fingerprint"] as? JsonPrimitive)?.contentOrNull,
        )
        assertEquals("Wi-Fi (192.168.1.0/24)", (parsed["networkLabel"] as? JsonPrimitive)?.contentOrNull)
        assertFalse(parsed.containsKey("wifiName"))
    }

    @Test
    fun differentiatesSameSubnetNetworksByGatewayDnsOrHashedWifiIdentityAndHandlesNoNetwork() {
        val homeWifi = AndroidNetworkFingerprint.buildNetworkFingerprint(
            transport = "wifi",
            interfaceName = "wlan0",
            ipv4Subnets = listOf("192.168.1.0/24"),
            ipv4Gateways = listOf("192.168.1.1"),
            ipv4DnsServers = listOf("8.8.8.8", "192.168.1.1"),
            rawWifiSsid = "\"HomeLan\"",
            rawWifiBssid = "AA:BB:CC:DD:EE:01",
        )
        val cafeWifi = AndroidNetworkFingerprint.buildNetworkFingerprint(
            transport = "wifi",
            interfaceName = "wlan0",
            ipv4Subnets = listOf("192.168.1.0/24"),
            ipv4Gateways = listOf("192.168.1.1"),
            ipv4DnsServers = listOf("192.168.1.1", "8.8.8.8"),
            rawWifiSsid = "\"PublicCafe\"",
            rawWifiBssid = "AA:BB:CC:DD:EE:99",
        )

        assertNotEquals(homeWifi.fingerprint, cafeWifi.fingerprint)
        assertFalse(
            "Raw SSID must be hashed rather than embedded verbatim in fingerprint",
            homeWifi.fingerprint.contains("HomeLan"),
        )
        assertFalse(
            "Raw BSSID must be hashed rather than embedded verbatim in fingerprint",
            homeWifi.fingerprint.contains("aa:bb:cc:dd:ee:01"),
        )
        assertTrue(homeWifi.fingerprint.contains(":dns=192.168.1.1,8.8.8.8:"))
        assertEquals("HomeLan", homeWifi.wifiName)
        assertEquals("Wi-Fi (HomeLan · 192.168.1.0/24)", homeWifi.networkLabel)

        val noNet = AndroidNetworkFingerprint.noActiveNetwork()
        assertEquals(
            """{"ok":false,"transport":"none","fingerprint":"","networkLabel":""}""",
            noNet.toJsonString(),
        )
    }
}
