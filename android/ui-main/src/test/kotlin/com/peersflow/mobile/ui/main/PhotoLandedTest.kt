package com.peersflow.mobile.ui.main

import com.peersflow.mobile.wire.ImageAttachment
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PhotoLandedTest {
    private fun img() = ComposerImage("i", ImageAttachment("image/jpeg", "AA=="))

    @Test fun photoMessageMatchesComposedTranscriptText() {
        val p = PendingMsg("p", "look at this", PendingMsg.Status.SENT, images = listOf(img()))
        val t = "[Image #1] look at this I attached one image; [Image #1] marks where it belongs in the text above. The image is available at this absolute path: [Image #1] /x/phone1-ab.jpg"
        assertTrue(landed(p, setOf(t)))
        assertFalse(landed(p, setOf("look at this")))
    }

    @Test fun plainTextStillMatchesExactly() {
        assertTrue(landed(PendingMsg("p", "hi  there", PendingMsg.Status.SENT), setOf("hi there")))
    }
}
