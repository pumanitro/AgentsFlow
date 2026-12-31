package com.peersflow.mobile.voice

import java.io.IOException

/**
 * The provider could not be used at all (no key, no connection in time, recognizer error). The engine falls back.
 * [status] is the HTTP status of the cloud's refusal, when there was one.
 */
class SttUnavailable(message: String, val status: Int? = null) : IOException(message) {
    /** The cloud's own sentence about the refusal, key-redacted, without our words around it. */
    internal var reason: String? = null

    /** What the user reads when the turn ends with this; the message itself is technical and goes to the log. */
    internal var userMessage: String? = null
}
