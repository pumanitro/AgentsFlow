package com.peersflow.mobile.voice

import android.speech.SpeechRecognizer

internal fun onDeviceErrorName(code: Int): String = when (code) {
    SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "NETWORK_TIMEOUT"
    SpeechRecognizer.ERROR_NETWORK -> "NETWORK"
    SpeechRecognizer.ERROR_AUDIO -> "AUDIO"
    SpeechRecognizer.ERROR_SERVER -> "SERVER"
    SpeechRecognizer.ERROR_CLIENT -> "CLIENT"
    SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "SPEECH_TIMEOUT"
    SpeechRecognizer.ERROR_NO_MATCH -> "NO_MATCH"
    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "RECOGNIZER_BUSY"
    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "INSUFFICIENT_PERMISSIONS"
    SpeechRecognizer.ERROR_TOO_MANY_REQUESTS -> "TOO_MANY_REQUESTS"
    SpeechRecognizer.ERROR_SERVER_DISCONNECTED -> "SERVER_DISCONNECTED"
    SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED -> "LANGUAGE_NOT_SUPPORTED"
    SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> "LANGUAGE_UNAVAILABLE"
    else -> code.toString()
}

/** The recognizer reported [code]. */
internal fun onDeviceFailure(code: Int) =
    SttUnavailable("on-device recognizer error ${onDeviceErrorName(code)}").apply { userMessage = onDeviceSentence(code) }

private fun onDeviceSentence(code: Int): String = when (code) {
    SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT ->
        "No words were heard. Tap the mic and talk a little louder."
    SpeechRecognizer.ERROR_AUDIO, SpeechRecognizer.ERROR_RECOGNIZER_BUSY ->
        "The microphone is busy. Close other apps that record, then try again."
    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS ->
        "Speech recognition may not use the microphone. Allow it in the phone's settings, then try again."
    SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT ->
        "Speech recognition has no connection. Check the internet, then try again."
    SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE ->
        "The phone cannot recognise this language yet. Add it in the phone's speech settings, then try again."
    SpeechRecognizer.ERROR_TOO_MANY_REQUESTS ->
        "Speech recognition was used too often. Wait a minute, then try again."
    else -> "The phone's speech recognition stopped. Tap the mic to try again."
}

internal fun noRecognizer() = SttUnavailable("no speech recognizer on this device").apply {
    userMessage = "This phone has no speech recognition. Turn on Google's speech service in the phone's settings, then try again."
}
