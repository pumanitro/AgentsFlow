package com.peersflow.mobile.voice.live

import android.content.Context
import android.media.MediaRecorder
import android.os.Handler
import android.os.HandlerThread
import com.peersflow.mobile.voice.VoiceLog
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.android.asCoroutineDispatcher
import org.webrtc.PeerConnectionFactory
import org.webrtc.audio.JavaAudioDeviceModule

/**
 * The process-wide half of the live transport: one thread that owns every WebRTC and routing call, and one
 * [PeerConnectionFactory]. Because the thread is shared, closing one conversation always finishes before the next starts.
 */
internal class WebRtcEngine(private val app: Context, private val log: VoiceLog) {
    val handler: Handler = Handler(HandlerThread("live-voice").apply { start() }.looper)
    val dispatcher: CoroutineDispatcher = handler.asCoroutineDispatcher()

    /** The current conversation's reaction to a broken microphone or speaker. Called on an audio thread. */
    @Volatile var onAudioError: ((reason: String) -> Unit)? = null

    /** Loads the native library on first use. Read on [handler]'s thread. */
    val factory: PeerConnectionFactory by lazy {
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(app).createInitializationOptions())
        val module = JavaAudioDeviceModule.builder(app)
            .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
            .setUseHardwareAcousticEchoCanceler(JavaAudioDeviceModule.isBuiltInAcousticEchoCancelerSupported())
            .setUseHardwareNoiseSuppressor(JavaAudioDeviceModule.isBuiltInNoiseSuppressorSupported())
            .setAudioRecordErrorCallback(recordErrors)
            .setAudioTrackErrorCallback(trackErrors)
            .createAudioDeviceModule()
        // The factory takes its own reference, so ours is dropped at once.
        try {
            PeerConnectionFactory.builder().setAudioDeviceModule(module).createPeerConnectionFactory()
        } finally {
            module.release()
        }
    }

    private val recordErrors = object : JavaAudioDeviceModule.AudioRecordErrorCallback {
        override fun onWebRtcAudioRecordInitError(message: String?) = report("mic_failed", "init")
        override fun onWebRtcAudioRecordStartError(code: JavaAudioDeviceModule.AudioRecordStartErrorCode?, message: String?) =
            report("mic_failed", "start:$code")
        override fun onWebRtcAudioRecordError(message: String?) = report("mic_failed", "run")
    }

    private val trackErrors = object : JavaAudioDeviceModule.AudioTrackErrorCallback {
        override fun onWebRtcAudioTrackInitError(message: String?) = report("speaker_failed", "init")
        override fun onWebRtcAudioTrackStartError(code: JavaAudioDeviceModule.AudioTrackStartErrorCode?, message: String?) =
            report("speaker_failed", "start:$code")
        override fun onWebRtcAudioTrackError(message: String?) = report("speaker_failed", "run")
    }

    private fun report(reason: String, stage: String) {
        log.log("live audio device error reason=$reason stage=$stage")
        onAudioError?.invoke(reason)
    }
}
