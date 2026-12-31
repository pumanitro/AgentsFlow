package com.peersflow.mobile.glue

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import android.util.Log
import android.widget.Toast
import com.peersflow.mobile.R
import com.peersflow.mobile.wire.ApiClient
import com.peersflow.mobile.wire.ApiResult
import com.peersflow.mobile.wire.AppRelease
import com.peersflow.mobile.wire.AppUpdater
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The phone app the paired Mac has on offer. The browser does the download and hands the file to
 * Android's installer, so this app needs no permission to install anything.
 */
class AppUpdaterImpl(
    private val api: ApiClient,
    private val scope: CoroutineScope,
    override val installedVersionCode: Int,
    private val clock: () -> Long = SystemClock::elapsedRealtime,
) : AppUpdater {
    private val offered = MutableStateFlow<AppRelease?>(null)
    override val release: StateFlow<AppRelease?> = offered.asStateFlow()

    private var askedAt: Long? = null
    private val opening = AtomicBoolean(false)

    override fun refresh() {
        synchronized(this) {
            val now = clock()
            if (askedAt?.let { now - it < REFRESH_MS } == true) return
            askedAt = now
        }
        scope.launch {
            // No answer clears the offer too: with the Mac away there is nothing to download it from.
            offered.value = (api.appLatest() as? ApiResult.Ok)?.value?.takeIf { it.available }
        }
    }

    override fun install(ctx: Context) {
        if (!opening.compareAndSet(false, true)) return // a second tap must not open a second download
        scope.launch {
            try {
                val url = (api.appTicket() as? ApiResult.Ok)?.value?.url
                withContext(Dispatchers.Main) {
                    val opened = url != null && runCatching {
                        ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    }.onFailure { Log.w("PeersFlow", "no app opened the download (${it.javaClass.simpleName})") }.isSuccess
                    if (!opened) Toast.makeText(ctx, R.string.update_failed, Toast.LENGTH_SHORT).show()
                }
            } finally {
                opening.set(false)
            }
        }
    }

    companion object {
        const val REFRESH_MS = 60_000L

        fun installedVersionCode(ctx: Context): Int =
            ctx.packageManager.getPackageInfo(ctx.packageName, 0).longVersionCode.toInt()
    }
}
