package com.peersflow.mobile.glue

import com.peersflow.mobile.wire.ApiClient
import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.AppRelease
import com.peersflow.mobile.wire.fakes.FakeApiClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AppUpdaterImplTest {
    private var answer: ApiResult<AppRelease> = ApiResult.Ok(AppRelease(available = true, versionCode = 13, versionName = "0.5.0"))
    private var asked = 0
    private var now = 1_000L
    private val api = object : ApiClient by FakeApiClient() {
        override suspend fun appLatest(): ApiResult<AppRelease> { asked++; return answer }
    }
    private val updater = AppUpdaterImpl(api, CoroutineScope(Dispatchers.Unconfined), 12) { now }

    @Test fun asksTheMacAtMostOnceAMinute() {
        updater.refresh()
        assertEquals("0.5.0", updater.release.value?.versionName)
        now += 59_999
        updater.refresh()
        assertEquals(1, asked)
        now += 1
        updater.refresh()
        assertEquals(2, asked)
    }

    @Test fun nothingOnOfferAndNoAnswerAreBothNoRelease() {
        updater.refresh()
        answer = ApiResult.Ok(AppRelease(available = false))
        now += 60_000
        updater.refresh()
        assertNull(updater.release.value)
        answer = ApiResult.Err("network", "the Mac is off")
        now += 60_000
        updater.refresh()
        assertNull(updater.release.value)
    }
}
