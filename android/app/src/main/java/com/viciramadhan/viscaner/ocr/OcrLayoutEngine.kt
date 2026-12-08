package com.viciramadhan.viscaner.ocr

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Pure-Kotlin geometry and layout engine for VISCANER WP-03 Native ML Kit Text Recognition.
 *
 * Kept intentionally free of Android framework classes so it can be thoroughly unit-tested
 * under Gradle `testDebugUnitTest` on any JVM as well as executed on-device in Android.
 */
data class OcrRect(
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int
) {
    val width: Int get() = max(0, right - left)
    val height: Int get() = max(0, bottom - top)
    val centerX: Double get() = (left + right) / 2.0
    val centerY: Double get() = (top + bottom) / 2.0
}

data class OcrLineInput(
    val text: String,
    val box: OcrRect,
    val confidence: Float? = null,
    val language: String? = null
)

data class OcrBlockInput(
    val text: String,
    val box: OcrRect,
    val lines: List<OcrLineInput>
)

data class OcrKeyField(
    val label: String,
    val value: String
)

data class OcrTableData(
    val title: String,
    val rows: List<List<String>>
)

data class OcrSmartFields(
    val name: String? = null,
    val date: String? = null,
    val documentNumber: String? = null,
    val referenceNumber: String? = null,
    val amount: String? = null,
    val companyName: String? = null,
    val address: String? = null,
    val total: String? = null
)

data class OcrStructuredResult(
    val rawText: String,
    val structuredText: String,
    val headings: List<String>,
    val keyFields: List<OcrKeyField>,
    val tables: List<OcrTableData>,
    val smartFields: OcrSmartFields,
    val documentType: String,
    val ocrStatus: String,
    val confidenceLevel: String,
    val confidenceScore: Double,
    val confidenceNote: String,
    val detectedLanguage: String,
    val orderedLines: List<OcrLineInput>
)

object OcrLayoutEngine {

    private val MONEY_REGEX = Regex(
        """(?i)(?:Rp\.?\s*|IDR\s*|USD\s*|\$\s*)?\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?"""
    )
    private val DATE_REGEX = Regex(
        """\b(?:\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}|\d{1,2}\s+(?:Jan(?:uari)?|Feb(?:ruari)?|Mar(?:et)?|Apr(?:il)?|Mei|May|Jun(?:i)?|Jul(?:i)?|Agu(?:stus)?|Aug(?:ust)?|Sep(?:tember)?|Okt(?:ober)?|Oct(?:ober)?|Nov(?:ember)?|Des(?:ember)?|Dec(?:ember)?)\s+\d{2,4})\b""",
        RegexOption.IGNORE_CASE
    )
    private val DOC_NO_REGEX = Regex(
        """(?i)\b(?:nomor(?:\s+(?:surat|faktur|invoice|nota|dokumen|kwitansi|kuitansi|po|ref(?:erensi)?))?(?:\s*[:#-]\s*|\s+)|no\.(?:\s+(?:surat|faktur|invoice|nota|dokumen|kwitansi|kuitansi|po|ref(?:erensi)?))?(?:\s*[:#-]\s*|\s*)|no(?:\s+(?:surat|faktur|invoice|nota|dokumen|kwitansi|kuitansi|po|ref(?:erensi)?))?(?:\s*[:#-]\s*|\s+)|(?:invoice|faktur|ref(?:erence)?)\s*(?:#\s*|no\.?\s*[:#-]?\s*))(?=[A-Z0-9/\-._]*\d)([A-Z0-9][A-Z0-9/\-._]{2,32})"""
    )
    private val TOTAL_LABEL_REGEX = Regex(
        """(?i)\b(?:grand\s*total|total\s*(?:bayar|tagihan|pembayaran|harga|akhir)?|jumlah\s*(?:total|bayar)?|subtotal|amount\s*due)\b"""
    )
    private val COMPANY_REGEX = Regex(
        """(?i)\b(?:PT\.?|CV\.?|UD\.?|KOPERASI|YAYASAN|DINAS|KEMENTERIAN|PEMERINTAH|UNIVERSITAS|RSUD|BANK)[ \t]+[A-Z0-9][A-Za-z0-9.,&\- \t]{2,55}"""
    )

    /**
     * Reconstructs reading order, paragraphs, tables, key-value fields, and confidence metrics
     * strictly from ML Kit recognized blocks/lines without inventing or altering any numbers/text.
     */
    fun analyze(
        blocks: List<OcrBlockInput>,
        imageWidth: Int,
        imageHeight: Int
    ): OcrStructuredResult {
        val allLines = blocks
            .flatMap { block ->
                if (block.lines.isNotEmpty()) {
                    block.lines
                } else if (block.text.isNotBlank()) {
                    listOf(OcrLineInput(block.text.trim(), block.box, null, null))
                } else {
                    emptyList()
                }
            }
            .mapNotNull { line ->
                val trimmed = line.text.trim()
                if (trimmed.isEmpty()) null else line.copy(text = trimmed)
            }

        if (allLines.isEmpty()) {
            return OcrStructuredResult(
                rawText = "",
                structuredText = "",
                headings = emptyList(),
                keyFields = emptyList(),
                tables = emptyList(),
                smartFields = OcrSmartFields(),
                documentType = "Other",
                ocrStatus = "Partially Readable",
                confidenceLevel = "Low",
                confidenceScore = 0.0,
                confidenceNote = "Tidak ada teks terbaca pada halaman ini (ML Kit Lokal).",
                detectedLanguage = "Indonesia / Inggris",
                orderedLines = emptyList()
            )
        }

        val heights = allLines.map { max(1, it.box.height) }.sorted()
        val medianHeight = heights[heights.size / 2].toDouble().coerceAtLeast(10.0)

        // 1. Group lines into visual horizontal rows using Y-center proximity, then sort L->R
        val sortedByTop = allLines.sortedWith(
            compareBy<OcrLineInput> { it.box.top }.thenBy { it.box.left }
        )

        val visualRows = mutableListOf<MutableList<OcrLineInput>>()
        for (line in sortedByTop) {
            val lineH = max(1, line.box.height).toDouble()
            val matchingRow = visualRows.lastOrNull { row ->
                val rowCenterY = row.map { it.box.centerY }.average()
                val rowAvgH = row.map { max(1, it.box.height) }.average()
                val localTol = max(4.0, min(medianHeight, max(rowAvgH, lineH)) * 0.58)
                val verticalOverlap =
                    min(row.maxOf { it.box.bottom }, line.box.bottom) -
                        max(row.minOf { it.box.top }, line.box.top)
                abs(line.box.centerY - rowCenterY) <= localTol ||
                    verticalOverlap >= min(rowAvgH, lineH) * 0.45
            }
            if (matchingRow != null) {
                matchingRow.add(line)
            } else {
                visualRows.add(mutableListOf(line))
            }
        }

        val normalizedRows = visualRows.map { row ->
            row.sortedBy { it.box.left }
        }
        val orderedLines = normalizedRows.flatten()

        // 2. Build verbatim raw text and paragraph-preserved structured text
        val rawLines = mutableListOf<String>()
        val structuredBuilder = StringBuilder()
        var prevRowBottom: Int? = null
        val pageWidth = max(imageWidth, orderedLines.maxOf { it.box.right }.coerceAtLeast(100))

        for (row in normalizedRows) {
            val rowTop = row.minOf { it.box.top }
            val rowBottom = row.maxOf { it.box.bottom }
            val rowJoined = joinVisualRow(row, medianHeight)
            rawLines.add(rowJoined)

            if (prevRowBottom != null) {
                val gap = rowTop - prevRowBottom
                if (gap > medianHeight * 1.45) {
                    structuredBuilder.append("\n\n")
                } else {
                    structuredBuilder.append("\n")
                }
            }
            structuredBuilder.append(rowJoined)
            prevRowBottom = rowBottom
        }

        val rawText = rawLines.joinToString("\n").trim()
        val structuredText = structuredBuilder.toString().trim()

        // 3. Detect headings (top lines, uppercase/short titles, or larger font height)
        val headings = extractHeadings(normalizedRows, medianHeight, pageWidth)

        // 4. Detect tabular structures (consecutive multi-column visual rows with clear gaps)
        val tables = extractTables(normalizedRows, medianHeight, pageWidth)

        // 5. Extract key-value fields verbatim (Label: Value or 2-column label/value rows)
        val keyFields = extractKeyFields(normalizedRows, medianHeight)

        // 6. Extract smart fields strictly verbatim without modifying numbers/dates/IDs
        val smartFields = extractSmartFields(rawLines, keyFields)

        // 7. Classify document type
        val documentType = classifyDocumentType(rawText, tables, smartFields)

        // 8. Compute confidence score and quality indicator
        val scoredLines = orderedLines.mapNotNull { it.confidence?.toDouble() }
        val avgConfidence = if (scoredLines.isNotEmpty()) {
            scoredLines.average().coerceIn(0.0, 1.0)
        } else {
            // Heuristic when platform recognizer omits float confidence
            val charCount = rawText.replace(Regex("\\s+"), "").length
            when {
                charCount >= 40 -> 0.85
                charCount >= 12 -> 0.74
                else -> 0.58
            }
        }

        val confidenceLevel = when {
            avgConfidence >= 0.80 -> "High"
            avgConfidence >= 0.58 -> "Medium"
            else -> "Low"
        }

        val ocrStatus = if (rawText.replace(Regex("\\s+"), "").length < 3 || avgConfidence < 0.35) {
            "Partially Readable"
        } else {
            "Completed"
        }

        val detectedLanguage = detectLanguageHint(orderedLines, rawText)
        val confidencePct = (avgConfidence * 100.0).toInt().coerceIn(0, 100)
        val confidenceNote = when (confidenceLevel) {
            "High" -> "ML Kit Lokal (Offline): pembacaan tajam ($confidencePct% estimasi keyakinan, ${orderedLines.size} baris)."
            "Medium" -> "ML Kit Lokal (Offline): sebagian teks terbaca cukup baik ($confidencePct%, ${orderedLines.size} baris). Periksa angka penting."
            else -> "ML Kit Lokal (Offline): kualitas teks rendah ($confidencePct%). Pertimbangkan scan ulang atau tingkatkan dengan AI Gemini."
        }

        return OcrStructuredResult(
            rawText = rawText,
            structuredText = structuredText,
            headings = headings,
            keyFields = keyFields,
            tables = tables,
            smartFields = smartFields,
            documentType = documentType,
            ocrStatus = ocrStatus,
            confidenceLevel = confidenceLevel,
            confidenceScore = (avgConfidence * 1000.0).toInt() / 1000.0,
            confidenceNote = confidenceNote,
            detectedLanguage = detectedLanguage,
            orderedLines = orderedLines
        )
    }

    private fun joinVisualRow(row: List<OcrLineInput>, medianHeight: Double): String {
        if (row.size == 1) return row[0].text
        val sb = StringBuilder(row[0].text)
        for (i in 1 until row.size) {
            val prev = row[i - 1]
            val curr = row[i]
            val gap = curr.box.left - prev.box.right
            if (gap > medianHeight * 1.8) {
                sb.append("  |  ")
            } else {
                sb.append(" ")
            }
            sb.append(curr.text)
        }
        return sb.toString()
    }

    private fun extractHeadings(
        rows: List<List<OcrLineInput>>,
        medianHeight: Double,
        pageWidth: Int
    ): List<String> {
        val result = mutableListOf<String>()
        val topLimit = min(rows.size, 6)
        for (i in 0 until topLimit) {
            val row = rows[i]
            val text = row.joinToString(" ") { it.text }.trim()
            if (text.length < 3 || text.length > 90) continue
            val avgH = row.map { it.box.height }.average()
            val isLargerFont = avgH >= medianHeight * 1.18
            val letters = text.filter { it.isLetter() }
            val isMostlyUppercase = letters.length >= 4 &&
                letters.count { it.isUpperCase() }.toDouble() / letters.length >= 0.78
            val rowLeft = row.minOf { it.box.left }
            val rowRight = row.maxOf { it.box.right }
            val centered = abs(((rowLeft + rowRight) / 2.0) - (pageWidth / 2.0)) <= pageWidth * 0.16

            if ((isLargerFont || isMostlyUppercase || (i == 0 && centered)) && !text.contains(":")) {
                if (text !in result) result.add(text)
            }
            if (result.size >= 4) break
        }
        return result
    }

    private fun extractTables(
        rows: List<List<OcrLineInput>>,
        medianHeight: Double,
        pageWidth: Int
    ): List<OcrTableData> {
        val minColGap = max(medianHeight * 1.35, pageWidth * 0.035)
        val tables = mutableListOf<OcrTableData>()
        var currentRows = mutableListOf<List<String>>()

        fun flushTable() {
            if (currentRows.size >= 2) {
                val maxCols = currentRows.maxOf { it.size }
                if (maxCols >= 2) {
                    val normalized = currentRows.map { r ->
                        if (r.size == maxCols) r else r + List(maxCols - r.size) { "" }
                    }
                    tables.add(
                        OcrTableData(
                            title = "Tabel ${tables.size + 1}",
                            rows = normalized
                        )
                    )
                }
            }
            currentRows = mutableListOf()
        }

        for (row in rows) {
            val cells = splitRowIntoColumnCells(row, minColGap)
            val isMultiCol = cells.size >= 2
            val looksLikeKeyValue = cells.size == 2 && cells[0].endsWith(":")
            if (isMultiCol && !looksLikeKeyValue) {
                currentRows.add(cells)
            } else {
                flushTable()
            }
        }
        flushTable()
        return tables
    }

    private fun splitRowIntoColumnCells(row: List<OcrLineInput>, minColGap: Double): List<String> {
        if (row.isEmpty()) return emptyList()
        val cells = mutableListOf<StringBuilder>()
        cells.add(StringBuilder(row[0].text))
        for (i in 1 until row.size) {
            val gap = row[i].box.left - row[i - 1].box.right
            if (gap >= minColGap) {
                cells.add(StringBuilder(row[i].text))
            } else {
                cells.last().append(" ").append(row[i].text)
            }
        }
        return cells.map { it.toString().trim() }.filter { it.isNotEmpty() }
    }

    private fun extractKeyFields(
        rows: List<List<OcrLineInput>>,
        medianHeight: Double
    ): List<OcrKeyField> {
        val fields = mutableListOf<OcrKeyField>()
        val seen = mutableSetOf<String>()

        for (row in rows) {
            val combined = row.joinToString(" ") { it.text }.trim()
            val colonIdx = combined.indexOf(':')
            if (colonIdx in 2..36) {
                val label = combined.substring(0, colonIdx).trim()
                val value = combined.substring(colonIdx + 1).trim()
                if (label.isNotEmpty() && value.isNotEmpty() && !label.contains("http", ignoreCase = true)) {
                    val key = "${label.lowercase()}|${value.lowercase()}"
                    if (seen.add(key)) {
                        fields.add(OcrKeyField(label = label, value = value))
                    }
                    continue
                }
            }
            // Two-cell row where right cell looks like a value/date/nominal
            if (row.size == 2) {
                val gap = row[1].box.left - row[0].box.right
                val left = row[0].text.trim().trimEnd(':')
                val right = row[1].text.trim()
                if (
                    gap > medianHeight * 1.4 &&
                    left.length in 2..34 &&
                    right.isNotEmpty() &&
                    (TOTAL_LABEL_REGEX.containsMatchIn(left) || MONEY_REGEX.containsMatchIn(right) || DATE_REGEX.containsMatchIn(right))
                ) {
                    val key = "${left.lowercase()}|${right.lowercase()}"
                    if (seen.add(key)) {
                        fields.add(OcrKeyField(label = left, value = right))
                    }
                }
            }
            if (fields.size >= 16) break
        }
        return fields
    }

    private fun extractSmartFields(
        lines: List<String>,
        keyFields: List<OcrKeyField>
    ): OcrSmartFields {
        val fullText = lines.joinToString("\n")
        val docNo = DOC_NO_REGEX.find(fullText)?.groupValues?.getOrNull(1)?.trim()
        val dateVal = keyFields.firstOrNull {
            it.label.contains("tgl", true) || it.label.contains("tanggal", true) || it.label.contains("date", true)
        }?.value ?: DATE_REGEX.find(fullText)?.value?.trim()

        val totalField = keyFields.lastOrNull { TOTAL_LABEL_REGEX.containsMatchIn(it.label) }?.value
            ?: lines.lastOrNull { TOTAL_LABEL_REGEX.containsMatchIn(it) }?.let { line ->
                MONEY_REGEX.findAll(line).lastOrNull()?.value?.trim()
            }

        val amountVal = totalField ?: MONEY_REGEX.findAll(fullText).lastOrNull()?.value?.trim()
        val companyVal = COMPANY_REGEX.find(fullText)?.value?.trim()
        val nameVal = keyFields.firstOrNull {
            it.label.equals("nama", true) || it.label.equals("name", true) || it.label.contains("kepada", true)
        }?.value
        val addressVal = keyFields.firstOrNull {
            it.label.contains("alamat", true) || it.label.contains("address", true)
        }?.value
        val refVal = keyFields.firstOrNull {
            it.label.contains("ref", true) || it.label.contains("kode", true)
        }?.value

        return OcrSmartFields(
            name = nameVal,
            date = dateVal,
            documentNumber = docNo,
            referenceNumber = refVal,
            amount = amountVal,
            companyName = companyVal,
            address = addressVal,
            total = totalField
        )
    }

    private fun classifyDocumentType(
        text: String,
        tables: List<OcrTableData>,
        smart: OcrSmartFields
    ): String {
        val lower = text.lowercase()
        return when {
            lower.contains("kartu tanda penduduk") || (lower.contains("nik") && lower.contains("provinsi")) -> "Identity"
            lower.contains("invoice") || lower.contains("faktur") || lower.contains("tagihan") -> "Invoice"
            lower.contains("kuitansi") || lower.contains("kwitansi") || lower.contains("struk") || lower.contains("nota") || lower.contains("receipt") -> "Receipt"
            lower.contains("perjanjian") || lower.contains("kontrak") || lower.contains("pasal ") -> "Contract"
            lower.contains("surat ") || lower.contains("dengan hormat") || lower.contains("mengetahui") || lower.contains("hormat kami") -> "Letter"
            tables.isNotEmpty() || smart.total != null -> "Business"
            else -> "Other"
        }
    }

    private fun detectLanguageHint(lines: List<OcrLineInput>, rawText: String): String {
        val langCounts = lines
            .mapNotNull { it.language?.lowercase()?.takeIf { l -> l.isNotBlank() && l != "und" } }
            .groupingBy { it }
            .eachCount()

        val idMarkers = Regex("""\b(yang|dengan|untuk|tanggal|nomor|jumlah|total|hormat|kepada|surat|rp)\b""", RegexOption.IGNORE_CASE)
            .findAll(rawText).count()
        val enMarkers = Regex("""\b(the|and|for|date|invoice|total|amount|dear|please|subject)\b""", RegexOption.IGNORE_CASE)
            .findAll(rawText).count()

        val hasId = (langCounts["id"] ?: 0) > 0 || idMarkers > 0
        val hasEn = (langCounts["en"] ?: 0) > 0 || enMarkers > 0
        return when {
            hasId && hasEn -> "Indonesia & Inggris"
            hasId -> "Bahasa Indonesia"
            hasEn -> "English"
            else -> "Latin (ID/EN)"
        }
    }
}
