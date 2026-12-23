package com.peersflow.mobile.live

/** Turns the foreground microphone service of a conversation on and off. */
interface LiveServiceControl {
    fun start()
    fun stop()
}
