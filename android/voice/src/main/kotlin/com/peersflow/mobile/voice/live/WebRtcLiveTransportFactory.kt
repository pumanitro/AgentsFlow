package com.peersflow.mobile.voice.live

import android.content.Context
import com.peersflow.mobile.voice.VoiceLog
import com.peersflow.mobile.wire.LiveVoiceTransport
import com.peersflow.mobile.wire.LiveVoiceTransportFactory

/** Makes one WebRTC transport per conversation. Cheap to construct: nothing native loads before the first `createOffer`. */
class WebRtcLiveTransportFactory(
    private val app: Context,
    private val log: VoiceLog = VoiceLog.NONE,
) : LiveVoiceTransportFactory {
    private val engine by lazy { WebRtcEngine(app, log) }

    override fun create(dataChannelLabel: String): LiveVoiceTransport =
        WebRtcLiveTransport(engine, CommsAudioRouter(app, engine.handler, log), dataChannelLabel, log)
}
