package com.viciramadhan.viscaner.share

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.webkit.MimeTypeMap
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.util.ArrayList

/**
 * VISCANER Native Multi-File Share Plugin.
 *
 * Fixes @capacitor/share's Android limitation where sharing >1 file forces MIME type `*/*`
 * and omits multi-URI ClipData — which causes apps like WhatsApp to treat multiple JPG pages
 * as generic documents instead of photos.
 *
 * Sets the exact shared MIME type (e.g. `image/jpeg` or `image/*`), attaches all FileProvider
 * URIs to `ClipData` with `FLAG_GRANT_READ_URI_PERMISSION`, and resolves `{ status: "cancelled" }`
 * cleanly when the user dismisses the share sheet.
 */
@CapacitorPlugin(name = "ViscanShare")
class ViscanSharePlugin : Plugin() {

    private var shareLauncher: ActivityResultLauncher<Intent>? = null

    @Volatile
    private var pendingCall: PluginCall? = null

    @Volatile
    private var activityStoppedDuringShare = false

    override fun load() {
        super.load()
        val act = activity ?: return
        shareLauncher = act.registerForActivityResult(
            ActivityResultContracts.StartActivityForResult()
        ) { result ->
            val call = pendingCall
            pendingCall = null
            if (call == null) return@registerForActivityResult

            val cancelled = result.resultCode == Activity.RESULT_CANCELED && !activityStoppedDuringShare
            activityStoppedDuringShare = false
            call.resolve(
                JSObject().apply {
                    put("status", if (cancelled) "cancelled" else "shared")
                }
            )
        }
    }

    protected override fun handleOnStop() {
        super.handleOnStop()
        if (pendingCall != null) {
            activityStoppedDuringShare = true
        }
    }

    @PluginMethod
    fun shareFiles(call: PluginCall) {
        if (pendingCall != null) {
            call.reject("Share sheet sedang terbuka.", "SHARE_IN_PROGRESS")
            return
        }

        val launcher = shareLauncher
        val act = activity
        if (launcher == null || act == null) {
            call.reject("Share plugin belum siap pada aktivitas ini.", "UNAVAILABLE")
            return
        }

        val filesArray = call.getArray("files")
        if (filesArray == null || filesArray.length() == 0) {
            call.reject("Minimal satu file wajib disertakan.", "INVALID_INPUT")
            return
        }

        val title = call.getString("title")
        val text = call.getString("text")
        val dialogTitle = call.getString("dialogTitle", "Bagikan Dokumen VISCANER")
        val explicitMime = call.getString("mimeType")?.trim()?.takeIf { it.isNotEmpty() }

        val contentUris = ArrayList<Uri>()
        val detectedMimes = ArrayList<String>()
        val authority = "${context.packageName}.fileprovider"

        try {
            for (i in 0 until filesArray.length()) {
                val rawUrl = filesArray.optString(i, "").trim()
                if (rawUrl.isEmpty()) continue
                if (!rawUrl.startsWith("file:")) {
                    call.reject("Hanya URI file:// lokal yang didukung.", "UNSUPPORTED_URI")
                    return
                }
                val filePath = Uri.parse(rawUrl).path
                if (filePath.isNullOrBlank()) {
                    call.reject("Path file tidak valid.", "INVALID_PATH")
                    return
                }
                val file = File(filePath)
                val contentUri = FileProvider.getUriForFile(act, authority, file)
                contentUris.add(contentUri)
                detectedMimes.add(detectMimeType(file.name))
            }
        } catch (ex: Throwable) {
            call.reject(ex.localizedMessage ?: "Gagal menyiapkan file untuk dibagikan.", "FILE_ERROR")
            return
        }

        if (contentUris.isEmpty()) {
            call.reject("Tidak ada file valid untuk dibagikan.", "INVALID_INPUT")
            return
        }

        val resolvedMime = explicitMime ?: resolveCommonMimeType(detectedMimes)
        val isMultiple = contentUris.size > 1
        val shareIntent = Intent(if (isMultiple) Intent.ACTION_SEND_MULTIPLE else Intent.ACTION_SEND).apply {
            type = resolvedMime
            if (!title.isNullOrBlank()) {
                putExtra(Intent.EXTRA_SUBJECT, title)
            }
            if (!text.isNullOrBlank()) {
                putExtra(Intent.EXTRA_TEXT, text)
            }
            if (isMultiple) {
                putParcelableArrayListExtra(Intent.EXTRA_STREAM, contentUris)
            } else {
                putExtra(Intent.EXTRA_STREAM, contentUris[0])
            }

            // Attach all URIs in ClipData so Android grants read permission for every file
            // and renders proper image thumbnails/album previews in WhatsApp & Android Sharesheet.
            val clip = ClipData.newUri(context.contentResolver, title ?: "VISCANER", contentUris[0])
            for (i in 1 until contentUris.size) {
                clip.addItem(ClipData.Item(contentUris[i]))
            }
            clipData = clip
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }

        val chooser = Intent.createChooser(shareIntent, dialogTitle).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }

        pendingCall = call
        activityStoppedDuringShare = false

        act.runOnUiThread {
            try {
                launcher.launch(chooser)
            } catch (ex: Throwable) {
                pendingCall = null
                activityStoppedDuringShare = false
                call.reject(ex.localizedMessage ?: "Gagal membuka menu berbagi Android.", "LAUNCH_FAILED")
            }
        }
    }

    private fun detectMimeType(fileName: String): String {
        val ext = fileName.substringAfterLast('.', "").lowercase()
        if (ext == "jpg" || ext == "jpeg") return "image/jpeg"
        if (ext == "png") return "image/png"
        if (ext == "webp") return "image/webp"
        if (ext == "pdf") return "application/pdf"
        if (ext.isNotEmpty()) {
            MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)?.let { return it }
        }
        return "*/*"
    }

    private fun resolveCommonMimeType(mimes: List<String>): String {
        if (mimes.isEmpty()) return "*/*"
        val unique = mimes.distinct()
        if (unique.size == 1) return unique[0]
        val topTypes = unique.map { it.substringBefore('/') }.distinct()
        if (topTypes.size == 1 && topTypes[0] != "*") {
            return "${topTypes[0]}/*"
        }
        return "*/*"
    }
}
