package com.peersflow.mobile.services

import android.content.ContextWrapper
import android.content.Intent
import com.peersflow.mobile.wire.AudioSource
import com.peersflow.mobile.wire.ConversationRepository
import com.peersflow.mobile.wire.EventStream
import com.peersflow.mobile.wire.OutcomesRepository
import com.peersflow.mobile.wire.Outbox
import com.peersflow.mobile.wire.ServerStatusRepository
import com.peersflow.mobile.wire.VoiceEngine
import com.peersflow.mobile.wire.VoiceHooks
import com.peersflow.mobile.wire.fakes.InMemorySessionStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Before
import org.junit.Test

class VoiceEntryTest {
    private val store = InMemorySessionStore()
    private val ctx = ContextWrapper(null)
    private val live = Intent()
    private val sources = mutableListOf<String>()

    /** Only the settings are read; anything else would be a mistake. */
    private inner class PrefsOnly : ServicesDeps {
        override val session get() = store
        override val repo: ConversationRepository get() = error("unused")
        override val events: EventStream get() = error("unused")
        override val outbox: Outbox get() = error("unused")
        override val outcomes: OutcomesRepository get() = error("unused")
        override val status: ServerStatusRepository get() = error("unused")
        override val voice: VoiceEngine get() = error("unused")
        override val audio: AudioSource get() = error("unused")
    }

    @Before fun setUp() {
        ServicesHost.deps = PrefsOnly()
        VoiceHooks.liveIntent = { _, source -> sources += source; live }
    }

    @After fun tearDown() {
        VoiceHooks.liveIntent = null
    }

    @Test fun conversationModeOnOpensTheLiveScreen() {
        assertSame(live, VoiceEntry.intent(ctx, "tile"))
        assertEquals(listOf("tile"), sources)
    }

    @Test fun conversationModeOffOpensTheClassicOverlay() {
        store.updatePrefs { it.copy(liveConversation = false) }
        assertNotSame(live, VoiceEntry.intent(ctx, "tile"))
        assertEquals(emptyList<String>(), sources)
    }

    @Test fun missingLiveScreenOpensTheClassicOverlay() {
        VoiceHooks.liveIntent = null
        assertNotSame(live, VoiceEntry.intent(ctx, "headset"))
    }

    @Test fun assistantIsNotShownWhileTheServiceIsNotBound() {
        assertFalse(LisaVoiceInteractionService.show("wake"))
    }
}
