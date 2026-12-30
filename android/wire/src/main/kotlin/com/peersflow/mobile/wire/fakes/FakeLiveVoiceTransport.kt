package com.peersflow.mobile.wire.fakes

import com.peersflow.mobile.wire.AudioLevels
import com.peersflow.mobile.wire.AudioRoute
import com.peersflow.mobile.wire.LiveVoiceTransport
import com.peersflow.mobile.wire.TransportState
import kotlinx.coroutines.flow.MutableStateFlow

/**
 * [LiveVoiceTransport] without WebRTC. `createOffer` moves to Connecting and returns [offer]; `acceptAnswer` moves to
 * Connected unless [connectOnAnswer] is false. Tests drive [state], [levels] and [route] directly.
 * As a factory: `LiveVoiceTransportFactory { label -> FakeLiveVoiceTransport(label) }`.
 */
class FakeLiveVoiceTransport(val dataChannelLabel: String = "oai-events") : LiveVoiceTransport {
    override val state = MutableStateFlow<TransportState>(TransportState.New)
    override val levels = MutableStateFlow(AudioLevels())
    override val route = MutableStateFlow(AudioRoute.SPEAKER)

    var offer: String = "fake-offer"
    var offerError: Exception? = null
    var connectOnAnswer: Boolean = true
    val answers = mutableListOf<String>()
    var muted = false
        private set
    var closeCount = 0
        private set

    override suspend fun createOffer(): String {
        offerError?.let { throw it }
        state.value = TransportState.Connecting
        return offer
    }

    override suspend fun acceptAnswer(sdp: String) {
        answers += sdp
        if (connectOnAnswer) state.value = TransportState.Connected
    }

    override fun setMuted(muted: Boolean) {
        this.muted = muted
    }

    var speakerCut = false
        private set

    override fun setSpeakerCut(cut: Boolean) {
        speakerCut = cut
    }

    override fun close() {
        closeCount++
        state.value = TransportState.Closed
    }
}
