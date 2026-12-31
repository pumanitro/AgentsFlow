package com.peersflow.mobile.data

import com.peersflow.mobile.data.SessionStoreImpl.StoredPrefs
import com.peersflow.mobile.wire.VoicePrefs
import com.peersflow.mobile.wire.WireJson
import org.junit.Assert.assertEquals
import org.junit.Test

class StoredPrefsTest {
    private val saved = mutableListOf<String>()
    private fun read(raw: String) = StoredPrefs.read(raw) { saved += it }
    private fun written(p: VoicePrefs) = WireJson.encodeToString(StoredPrefs.serializer(), StoredPrefs.of(p))

    @Test fun aRecordFromBeforeVersionsTurnsSpokenAnswersOnOnce() {
        val old = """{"voicePeerId":"p1","speakAlways":false,"quietFrom":60,"liveStt":false,"chatModel":"opus"}"""
        val want = VoicePrefs(voicePeerId = "p1", speakAlways = true, quietFrom = 60, liveStt = false, chatModel = "opus")

        assertEquals(want, read(old))
        assertEquals(3, WireJson.decodeFromString(StoredPrefs.serializer(), saved.single()).v)

        assertEquals("the upgraded record reads the same and is not saved again", want, read(saved.single()))
        assertEquals(1, saved.size)
    }

    @Test fun switchingSpokenAnswersOffAfterTheUpgradeSticks() {
        assertEquals(false, read(written(VoicePrefs(speakAlways = false))).speakAlways)
        assertEquals(emptyList<String>(), saved)
    }

    @Test fun aVersion2RecordListensAllTheTimeOnceAndKeepsItsOwnChoices() {
        val v2 = """{"speakAlways":false,"wakeOnBattery":false,"v":2}"""
        assertEquals(VoicePrefs(speakAlways = false, wakeOnBattery = true), read(v2))
        assertEquals(false, read(written(VoicePrefs(wakeOnBattery = false))).wakeOnBattery)
    }

    @Test fun theVoiceSwitchesRoundTrip() {
        val p = VoicePrefs(liveConversation = false, wakeWord = false, wakeOnBattery = false)
        assertEquals(p, read(written(p)))
    }
}
