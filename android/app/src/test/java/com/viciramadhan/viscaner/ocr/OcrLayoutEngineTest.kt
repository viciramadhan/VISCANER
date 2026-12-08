package com.viciramadhan.viscaner.ocr

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OcrLayoutEngineTest {

    @Test
    fun returnsEmptyPartiallyReadableWithoutHallucination() {
        val result = OcrLayoutEngine.analyze(emptyList(), 1200, 1600)
        assertEquals("", result.rawText)
        assertEquals("", result.structuredText)
        assertEquals("Partially Readable", result.ocrStatus)
        assertEquals("Low", result.confidenceLevel)
        assertEquals(0.0, result.confidenceScore, 1e-6)
    }

    @Test
    fun ordersBlocksAndPreservesParagraphBreaksAndSmallText() {
        // Deliberately pass blocks out of reading order
        val blocks = listOf(
            OcrBlockInput(
                text = "Paragraf kedua berisi keterangan rinci.",
                box = OcrRect(80, 320, 900, 352),
                lines = listOf(
                    OcrLineInput("Paragraf kedua berisi keterangan rinci.", OcrRect(80, 320, 900, 352), 0.91f, "id")
                )
            ),
            OcrBlockInput(
                text = "SURAT KETERANGAN RESMI",
                box = OcrRect(240, 60, 760, 110),
                lines = listOf(
                    OcrLineInput("SURAT KETERANGAN RESMI", OcrRect(240, 60, 760, 110), 0.96f, "id")
                )
            ),
            OcrBlockInput(
                text = "Nomor: 421/SK-HRD/XII/2026",
                box = OcrRect(80, 170, 540, 198),
                lines = listOf(
                    OcrLineInput("Nomor: 421/SK-HRD/XII/2026", OcrRect(80, 170, 540, 198), 0.92f, "id"),
                    OcrLineInput("Tanggal: 07 Desember 2026", OcrRect(80, 206, 520, 234), 0.90f, "id")
                )
            )
        )

        val result = OcrLayoutEngine.analyze(blocks, 1000, 1400)
        assertEquals("Completed", result.ocrStatus)
        assertEquals("High", result.confidenceLevel)
        assertEquals("Letter", result.documentType)
        assertTrue(result.headings.contains("SURAT KETERANGAN RESMI"))
        assertEquals("421/SK-HRD/XII/2026", result.smartFields.documentNumber)
        assertEquals("07 Desember 2026", result.smartFields.date)
        // Paragraph gap between y=234 and y=320 (> 1.45 * line height) preserves blank line
        assertTrue(result.structuredText.contains("\n\nParagraf kedua"))
        // Reading order puts heading first
        assertTrue(result.rawText.startsWith("SURAT KETERANGAN RESMI"))
    }

    @Test
    fun extractsTableRowsAndPreservesExactInvoiceNominals() {
        val lines = listOf(
            OcrLineInput("INVOICE PENJUALAN", OcrRect(300, 40, 720, 84), 0.95f, "id"),
            OcrLineInput("No. Invoice: INV-2026-0891", OcrRect(60, 120, 480, 148), 0.93f, "id"),
            // Table Header Row (y=220)
            OcrLineInput("Deskripsi", OcrRect(60, 220, 260, 248), 0.94f, "id"),
            OcrLineInput("Qty", OcrRect(520, 220, 590, 248), 0.93f, "id"),
            OcrLineInput("Harga", OcrRect(740, 220, 920, 248), 0.95f, "id"),
            // Table Row 1 (y=266)
            OcrLineInput("Kertas HVS A4", OcrRect(60, 266, 320, 294), 0.91f, "id"),
            OcrLineInput("10", OcrRect(525, 266, 575, 294), 0.96f, "id"),
            OcrLineInput("Rp 550.000", OcrRect(740, 266, 930, 294), 0.94f, "id"),
            // Table Row 2 (y=312)
            OcrLineInput("Tinta Hitam", OcrRect(60, 312, 290, 340), 0.90f, "id"),
            OcrLineInput("2", OcrRect(530, 312, 565, 340), 0.95f, "id"),
            OcrLineInput("Rp 325.500", OcrRect(740, 312, 930, 340), 0.93f, "id"),
            // Total Row (y=410)
            OcrLineInput("Grand Total", OcrRect(60, 410, 260, 440), 0.94f, "id"),
            OcrLineInput("Rp 875.500", OcrRect(740, 410, 940, 440), 0.97f, "id")
        )

        val result = OcrLayoutEngine.analyze(
            listOf(OcrBlockInput("invoice", OcrRect(40, 40, 960, 460), lines)),
            1000,
            1400
        )

        assertEquals("Invoice", result.documentType)
        assertEquals("INV-2026-0891", result.smartFields.documentNumber)
        assertEquals("Rp 875.500", result.smartFields.total)
        assertFalse("Tables should be extracted", result.tables.isEmpty())
        assertTrue("Table should have 3 columns", result.tables[0].rows[0].size == 3)
        assertEquals("Kertas HVS A4", result.tables[0].rows[1][0])
        assertEquals("10", result.tables[0].rows[1][1])
        assertEquals("Rp 550.000", result.tables[0].rows[1][2])
    }

    @Test
    fun handlesSignedAndStampedLetterGracefully() {
        val lines = listOf(
            OcrLineInput("PT NUSANTARA MAJU SEJAHTERA", OcrRect(180, 60, 820, 102), 0.93f, "id"),
            OcrLineInput("Dengan hormat,", OcrRect(80, 180, 320, 208), 0.92f, "id"),
            OcrLineInput("Mohon konfirmasi pembayaran sebesar Rp 12.450.000.", OcrRect(80, 224, 880, 252), 0.89f, "id"),
            OcrLineInput("Mengetahui,", OcrRect(620, 560, 820, 588), 0.86f, "id"),
            OcrLineInput("[STEMPEL LUNAS]", OcrRect(580, 620, 840, 650), 0.62f, "id"),
            OcrLineInput("Budi Santoso", OcrRect(620, 700, 830, 728), 0.88f, "id")
        )

        val result = OcrLayoutEngine.analyze(
            listOf(OcrBlockInput("letter", OcrRect(60, 60, 900, 740), lines)),
            1000,
            1200
        )

        assertEquals("Letter", result.documentType)
        assertTrue(result.rawText.contains("Rp 12.450.000"))
        assertTrue(result.rawText.contains("Budi Santoso"))
        assertEquals("Rp 12.450.000", result.smartFields.amount)
        assertTrue(result.smartFields.companyName?.contains("PT NUSANTARA MAJU") == true)
    }

    @Test
    fun avoidsFalseDocumentNumberOnWordsStartingWithNoAndPreservesStackedSmallText() {
        val lines = listOf(
            OcrLineInput("PT TEKNOLOGI NUSANTARA", OcrRect(180, 40, 820, 88), 0.95f, "id"),
            OcrLineInput("Tanggal: 07 November 2026", OcrRect(80, 120, 520, 148), 0.94f, "id"),
            OcrLineInput("Nominal: Rp 2.500.000", OcrRect(80, 156, 500, 184), 0.95f, "id"),
            OcrLineInput("Nomor Surat: 019/DIR-TN/XI/2026", OcrRect(80, 192, 620, 220), 0.96f, "id"),
            // Closely stacked small-font footnotes (h=12, gap=3px) must stay on separate lines
            OcrLineInput("Catatan kecil baris pertama.", OcrRect(80, 290, 420, 302), 0.90f, "id"),
            OcrLineInput("Catatan kecil baris kedua.", OcrRect(80, 305, 410, 317), 0.91f, "id")
        )

        val result = OcrLayoutEngine.analyze(
            listOf(OcrBlockInput("doc", OcrRect(60, 40, 860, 340), lines)),
            1000,
            1400
        )

        assertEquals("019/DIR-TN/XI/2026", result.smartFields.documentNumber)
        assertEquals("07 November 2026", result.smartFields.date)
        assertEquals("Rp 2.500.000", result.smartFields.amount)
        assertEquals("PT TEKNOLOGI NUSANTARA", result.smartFields.companyName)
        assertTrue(result.rawText.contains("Catatan kecil baris pertama.\nCatatan kecil baris kedua."))
    }
}

