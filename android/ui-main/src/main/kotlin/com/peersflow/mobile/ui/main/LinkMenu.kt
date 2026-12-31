package com.peersflow.mobile.ui.main

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.FileUriExposedException
import android.widget.Toast
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.TableChart
import androidx.compose.material.icons.outlined.TableRows
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** What was long-pressed: a link in the text ([cell] null), or a table cell, which may hold a [link]. */
internal data class LinkMenuTarget(val link: String?, val cell: String? = null, val row: String? = null, val table: String? = null)

internal fun openLink(context: Context, url: String) {
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try {
        context.startActivity(intent)
    } catch (_: ActivityNotFoundException) {
        cannotOpen(context)
    } catch (_: SecurityException) {
        cannotOpen(context)
    } catch (_: FileUriExposedException) {
        cannotOpen(context)
    }
}

private fun cannotOpen(context: Context) = Toast.makeText(context, R.string.md_no_app, Toast.LENGTH_SHORT).show()

private fun copyText(context: Context, text: String) {
    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Peers Flow", text))
    // Android 13+ shows its own notice.
    if (Build.VERSION.SDK_INT < 33) Toast.makeText(context, R.string.md_copied, Toast.LENGTH_SHORT).show()
}

/** One sheet for links in plain text and for table cells. */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalComposeUiApi::class)
@Composable
internal fun LinkMenu(target: LinkMenuTarget, onDismiss: () -> Unit) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = UiColors.surface,
        contentColor = UiColors.onBg,
        // The sheet is its own window: export the row tags there too.
        modifier = Modifier.semantics { testTagsAsResourceId = true },
    ) {
        LinkMenuBody(target, onDismiss)
    }
}

@Composable
private fun LinkMenuBody(target: LinkMenuTarget, onDismiss: () -> Unit) {
    val context = LocalContext.current
    Column(
        Modifier.testTag("md_menu").verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = 12.dp),
    ) {
        val pressed = target.link ?: target.cell.orEmpty()
        if (pressed.isNotBlank()) {
            Text(
                pressed,
                color = UiColors.muted,
                fontSize = 13.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, bottom = 8.dp),
            )
        }
        target.link?.let { url ->
            MenuRow(R.string.md_open_link, Icons.AutoMirrored.Outlined.OpenInNew, "md_menu_open_link") { onDismiss(); openLink(context, url) }
        }
        @Composable
        fun copyRow(@StringRes label: Int, icon: ImageVector, tag: String, text: String?) {
            if (text != null) MenuRow(label, icon, tag) { copyText(context, text); onDismiss() }
        }
        copyRow(R.string.md_copy_link, Icons.Outlined.Link, "md_menu_copy_link", target.link)
        copyRow(R.string.md_copy_cell, Icons.Outlined.ContentCopy, "md_menu_copy_cell", target.cell)
        copyRow(R.string.md_copy_row, Icons.Outlined.TableRows, "md_menu_copy_row", target.row)
        copyRow(R.string.md_copy_table, Icons.Outlined.TableChart, "md_menu_copy_table", target.table)
    }
}

/** Same row as the agent and model sheets: outlined, 8 dp apart. */
@Composable
private fun MenuRow(@StringRes label: Int, icon: ImageVector, tag: String, onClick: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .heightIn(min = 48.dp)
            .clip(shape)
            .border(1.5.dp, UiColors.outline, shape)
            .testTag(tag)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, tint = UiColors.onBg)
        Spacer(Modifier.width(12.dp))
        Text(stringResource(label), color = UiColors.onBg, fontSize = 16.sp, fontWeight = FontWeight.Medium)
    }
}

@Preview(widthDp = 360)
@Composable
private fun LinkMenuCellPreview() = UiMainTheme {
    val url = "https://example.org/artifact/Awig5xs768i48h7YHJhpX7"
    Column(Modifier.background(UiColors.surface).padding(top = 16.dp)) { LinkMenuBody(LinkMenuTarget(url, url, url, url)) {} }
}

@Preview(widthDp = 360)
@Composable
private fun LinkMenuPlainLinkPreview() = UiMainTheme {
    Column(Modifier.background(UiColors.surface).padding(top = 16.dp)) { LinkMenuBody(LinkMenuTarget("https://example.org/notes")) {} }
}
