package com.peersflow.mobile.wire.fakes

import com.peersflow.mobile.wire.AudioSource
import com.peersflow.mobile.wire.ListenHandle
import com.peersflow.mobile.wire.SttConfig
import com.peersflow.mobile.wire.SttResult
import com.peersflow.mobile.wire.TtsHandle
import com.peersflow.mobile.wire.VoiceEngine
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow

/** `listen` yields "fake transcript" on finish; `speak` completes at once. Spoken texts land in [spoken]. */
class FakeVoiceEngine(var transcript: String = "fake transcript") : VoiceEngine {
    override val vocabulary = MutableStateFlow<List<String>>(emptyList())
    val spoken = mutableListOf<String>()
    var cancelled = 0
        private set

    private var end = MutableSharedFlow<Unit>(replay = 1)
    private var config = SttConfig()
    var turns = 0
        private set

    /** The speaker goes quiet: like the real engine, this ends only a turn that did not ask to keep listening. */
    fun pause() { if (!config.keepListening) end.tryEmit(Unit) }

    /** The recording ends by itself (microphone taken away, recogniser gone). */
    fun breakOff() { end.tryEmit(Unit) }

    override fun listen(config: SttConfig, source: AudioSource, onPartial: (String) -> Unit): ListenHandle {
        this.config = config
        turns++
        val mine = MutableSharedFlow<Unit>(replay = 1).also { end = it }
        return object : ListenHandle {
            override val endOfSpeech: Flow<Unit> = mine
            override suspend fun finish(): SttResult = SttResult(transcript, "pl", "fake", 0)
            override fun cancel() {
                cancelled++
            }
        }
    }

    override suspend fun speak(text: String, cacheKey: String?): TtsHandle {
        spoken += text
        return object : TtsHandle {
            override suspend fun await() {}
            override fun stop() {}
        }
    }
}
