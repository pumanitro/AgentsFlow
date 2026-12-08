package com.peersflow.mobile.ui.main

import android.content.Context
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import android.util.Base64
import androidx.compose.ui.graphics.asImageBitmap
import com.peersflow.mobile.wire.ImageAttachment
import java.io.ByteArrayOutputStream

/**
 * Turns a picked photo into what the Mac receives: a JPEG no longer than [MAX_EDGE] px on its
 * long side (a 12 MP camera shot drops from ~4 MB to ~300 KB), with EXIF rotation applied.
 */
internal object PhotoEncoder {
    private const val MAX_EDGE = 1920
    private const val QUALITY = 85
    private const val THUMB_EDGE = 192

    fun encode(context: Context, uri: Uri): ComposerImage {
        val src = ImageDecoder.createSource(context.contentResolver, uri)
        val bmp = ImageDecoder.decodeBitmap(src) { decoder, info, _ ->
            val w = info.size.width; val h = info.size.height
            val scale = MAX_EDGE.toFloat() / maxOf(w, h)
            if (scale < 1f) decoder.setTargetSize((w * scale).toInt().coerceAtLeast(1), (h * scale).toInt().coerceAtLeast(1))
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        }
        val out = ByteArrayOutputStream()
        bmp.compress(Bitmap.CompressFormat.JPEG, QUALITY, out)
        val bytes = out.toByteArray()
        val thumbScale = THUMB_EDGE.toFloat() / maxOf(bmp.width, bmp.height)
        val thumb = if (thumbScale < 1f) Bitmap.createScaledBitmap(bmp, (bmp.width * thumbScale).toInt().coerceAtLeast(1),
            (bmp.height * thumbScale).toInt().coerceAtLeast(1), true) else bmp
        return ComposerImage(
            id = java.util.UUID.randomUUID().toString(),
            attachment = ImageAttachment("image/jpeg", Base64.encodeToString(bytes, Base64.NO_WRAP)),
            preview = thumb.asImageBitmap(),
        )
    }

}
