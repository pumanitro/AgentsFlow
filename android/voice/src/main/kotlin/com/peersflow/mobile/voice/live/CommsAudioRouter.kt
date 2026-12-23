package com.peersflow.mobile.voice.live

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import com.peersflow.mobile.voice.VoiceLog
import com.peersflow.mobile.wire.AudioRoute
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * Puts the phone into "voice call" audio for one conversation and back again. [start] and [stop] must run on
 * [handler]'s thread; device changes arrive there too, so a headset plugged in mid-conversation takes over.
 */
internal class CommsAudioRouter(
    app: Context,
    private val handler: Handler,
    private val log: VoiceLog,
) {
    private val audio = app.getSystemService(AudioManager::class.java)
    private val _route = MutableStateFlow(AudioRoute.SPEAKER)
    val route: StateFlow<AudioRoute> = _route

    private var focus: AudioFocusRequest? = null
    private var requestedId: Int? = null
    private var started = false

    private val deviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = applyBest()
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = applyBest()
    }
    private val changedListener = AudioManager.OnCommunicationDeviceChangedListener { publish(it) }

    fun start() {
        if (started) return
        started = true
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            .setOnAudioFocusChangeListener({ log.log("live audio focus change=$it") }, handler)
            .build()
        focus = request
        val granted = audio.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        audio.addOnCommunicationDeviceChangedListener({ handler.post(it) }, changedListener)
        audio.registerAudioDeviceCallback(deviceCallback, handler)
        applyBest()
        log.log("live audio on focus=$granted route=${_route.value}")
    }

    fun stop() {
        if (!started) return
        started = false
        requestedId = null
        // Each step on its own: one failing must not leave the phone stuck in call audio.
        quietly { audio.unregisterAudioDeviceCallback(deviceCallback) }
        quietly { audio.removeOnCommunicationDeviceChangedListener(changedListener) }
        quietly { audio.clearCommunicationDevice() }
        quietly { audio.mode = AudioManager.MODE_NORMAL }
        quietly { focus?.let(audio::abandonAudioFocusRequest) }
        focus = null
        log.log("live audio off")
    }

    private fun applyBest() {
        if (!started) return
        val available = audio.availableCommunicationDevices
        val ranked = RoutePolicy.ranked(available.map { RouteDevice(it.id, it.type, it.productName?.toString().orEmpty()) })
        for (candidate in ranked) {
            if (candidate.id == requestedId) return
            val device = available.first { it.id == candidate.id }
            if (runCatching { audio.setCommunicationDevice(device) }.getOrDefault(false)) {
                requestedId = candidate.id
                publish(device)
                return
            }
            log.log("live audio route refused type=${candidate.type}")
        }
        requestedId = null
        publish(audio.communicationDevice)
    }

    private fun publish(device: AudioDeviceInfo?) {
        if (!started) return
        val route = device?.let { RoutePolicy.routeOf(it.type) } ?: return
        if (_route.value != route) log.log("live audio route=$route")
        _route.value = route
    }

    private inline fun quietly(step: () -> Unit) {
        runCatching(step).onFailure { log.log("live audio restore step failed ${it.javaClass.simpleName}") }
    }
}
