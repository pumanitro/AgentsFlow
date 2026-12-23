package com.peersflow.mobile.wake

import android.content.Context
import android.os.SystemClock
import android.util.Log
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.KeywordSpotter
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import com.peersflow.mobile.wire.WakeHit
import com.peersflow.mobile.wire.WakeWordDetector
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Listens for "Hi Lisa" on the phone itself; no sound leaves it and nothing is stored. [start] and [stop] return at
 * once, [running] is true exactly while the sound source is open. The model is loaded per run and freed after it.
 */
class SherpaWakeWordDetector(
    private val app: Context,
    private val source: WakeAudioSource = MicWakeAudioSource(),
) : WakeWordDetector {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val hits = MutableSharedFlow<WakeHit>(extraBufferCapacity = 4, onBufferOverflow = BufferOverflow.DROP_OLDEST)
    private val open = MutableStateFlow(false)
    private var job: Job? = null

    override val detections: SharedFlow<WakeHit> = hits
    override val running: StateFlow<Boolean> = open

    @Synchronized
    override fun start() {
        val before = job
        if (before?.isActive == true) return
        job = scope.launch {
            before?.join() // a stopped run may still be closing the microphone
            try {
                listen()
            } catch (e: RuntimeException) { // microphone refused or taken away; the service tries again
                if (isActive) Log.w(TAG, "listening ended: ${e.javaClass.simpleName} ${e.message}")
            } catch (e: LinkageError) {
                Log.e(TAG, "engine not available: ${e.javaClass.simpleName}")
            }
        }
    }

    @Synchronized
    override fun stop() {
        job?.cancel()
    }

    private suspend fun listen() {
        // The native engine ends the whole app when a file is missing, so look first.
        val present = app.assets.list(DIR).orEmpty().toSet()
        val missing = FILES - present
        check(missing.isEmpty()) { "model files missing, run wake/tools/fetch-model.sh: $missing" }
        val spotter = KeywordSpotter(app.assets, config())
        val stream = spotter.createStream("")
        try {
            source.open()
            open.value = true
            val gate = LoudnessGate()
            val frame = ShortArray(WakeAudioSource.FRAME)
            var quietUntil = 0L
            while (currentCoroutineContext().isActive && source.read(frame)) {
                for (samples in gate.accept(frame)) {
                    stream.acceptWaveform(samples, WakeAudioSource.SAMPLE_RATE)
                    while (spotter.isReady(stream)) {
                        spotter.decode(stream)
                        val keyword = spotter.getResult(stream).keyword
                        if (keyword.isBlank()) continue
                        spotter.reset(stream)
                        val now = SystemClock.elapsedRealtime()
                        if (now < quietUntil || !currentCoroutineContext().isActive) continue
                        quietUntil = now + COOLDOWN_MS
                        Log.i(TAG, "heard $keyword")
                        hits.tryEmit(WakeHit(keyword, System.currentTimeMillis()))
                    }
                }
            }
        } finally {
            source.close()
            open.value = false
            stream.release()
            spotter.release()
        }
    }

    private fun config() = KeywordSpotterConfig(
        featConfig = FeatureConfig(sampleRate = WakeAudioSource.SAMPLE_RATE, featureDim = 80),
        modelConfig = OnlineModelConfig(
            transducer = OnlineTransducerModelConfig(
                encoder = "$DIR/$ENCODER",
                decoder = "$DIR/$DECODER",
                joiner = "$DIR/$JOINER",
            ),
            tokens = "$DIR/$TOKENS",
            numThreads = 1,
            modelType = "zipformer2",
        ),
        keywordsFile = "$DIR/$KEYWORDS", // carries its own score and threshold per line
    )

    private companion object {
        const val TAG = "PeersFlowWake"
        const val DIR = "kws"
        const val MODEL = "epoch-12-avg-2-chunk-16-left-64"
        const val ENCODER = "encoder-$MODEL.int8.onnx"
        const val DECODER = "decoder-$MODEL.onnx"
        const val JOINER = "joiner-$MODEL.int8.onnx"
        const val TOKENS = "tokens.txt"
        const val KEYWORDS = "keywords.txt"
        val FILES = setOf(ENCODER, DECODER, JOINER, TOKENS, KEYWORDS)
        const val COOLDOWN_MS = 3_000L
    }
}
