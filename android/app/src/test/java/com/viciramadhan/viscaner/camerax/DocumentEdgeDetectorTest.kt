package com.viciramadhan.viscaner.camerax

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DocumentEdgeDetectorTest {

    @Test
    fun detectsFourCornersOfWhiteDocumentOnGreyDesk() {
        val w = 160
        val h = 120
        val gray = IntArray(w * h) { 82 }
        val chroma = IntArray(w * h) { 18 }

        // Draw white document sheet with dark handwriting lines inside [32..128, 18..102]
        for (y in 18 until 102) {
            for (x in 32 until 128) {
                val isTextStroke = (y % 9 == 0) && x in 42..118
                gray[y * w + x] = if (isTextStroke) 65 else 232
                chroma[y * w + x] = 6
            }
        }

        val result = DocumentEdgeDetector.analyzeLuminanceChroma(
            gray = gray,
            chroma = chroma,
            width = w,
            height = h,
            rotationDegrees = 0,
            mirrorHorizontal = false
        )

        assertTrue("Document sheet should be detected", result.detected)
        val corners = result.corners
        assertNotNull(corners)
        assertTrue(DocumentEdgeDetector.isValidConvexQuad(corners!!))
        assertTrue("Confidence should be >= 0.56", result.confidence >= 0.56)

        // Expected normalized bounds: x ~ 0.20..0.80, y ~ 0.15..0.85
        assertEquals(0.20, corners.topLeft.x, 0.08)
        assertEquals(0.15, corners.topLeft.y, 0.08)
        assertEquals(0.80, corners.topRight.x, 0.08)
        assertEquals(0.15, corners.topRight.y, 0.08)
        assertEquals(0.80, corners.bottomRight.x, 0.08)
        assertEquals(0.85, corners.bottomRight.y, 0.08)
        assertEquals(0.20, corners.bottomLeft.x, 0.08)
        assertEquals(0.85, corners.bottomLeft.y, 0.08)
    }

    @Test
    fun rejectsColorfulClutteredSceneWithoutPaper() {
        val w = 160
        val h = 120
        val gray = IntArray(w * h)
        val chroma = IntArray(w * h)

        for (y in 0 until h) {
            for (x in 0 until w) {
                val idx = y * w + x
                val hash = ((x * 73856093) xor (y * 19349663)) and 255
                gray[idx] = 80 + (hash % 110)
                // High saturation colored objects (furniture/toys/shirts)
                chroma[idx] = 110 + (hash % 90)
            }
        }

        val result = DocumentEdgeDetector.analyzeLuminanceChroma(gray, chroma, w, h, 0, false)
        assertFalse("Colorful scene without paper must not trigger false detection", result.detected)
    }

    @Test
    fun reportsImproveLightingForDarkFrames() {
        val w = 80
        val h = 60
        val gray = IntArray(w * h) { 24 }
        val chroma = IntArray(w * h) { 5 }

        val result = DocumentEdgeDetector.analyzeLuminanceChroma(gray, chroma, w, h, 0, false)
        assertFalse(result.detected)
        assertEquals("IMPROVE LIGHTING", result.guidance)
    }

    @Test
    fun rotatesAndMirrorsNormalizedCoordinatesCorrectly() {
        val p = NormalizedPoint(0.2, 0.1)

        val r90 = DocumentEdgeDetector.rotateNormalizedPoint(p, 90, false)
        assertEquals(0.9, r90.x, 1e-6)
        assertEquals(0.2, r90.y, 1e-6)

        val r180 = DocumentEdgeDetector.rotateNormalizedPoint(p, 180, false)
        assertEquals(0.8, r180.x, 1e-6)
        assertEquals(0.9, r180.y, 1e-6)

        val r270 = DocumentEdgeDetector.rotateNormalizedPoint(p, 270, false)
        assertEquals(0.1, r270.x, 1e-6)
        assertEquals(0.8, r270.y, 1e-6)

        val mirrored = DocumentEdgeDetector.rotateNormalizedPoint(p, 0, true)
        assertEquals(0.8, mirrored.x, 1e-6)
        assertEquals(0.1, mirrored.y, 1e-6)
    }

    @Test
    fun rejectsSelfIntersectingOrDegenerateQuads() {
        val bowtie = DocumentQuad(
            topLeft = NormalizedPoint(0.1, 0.1),
            topRight = NormalizedPoint(0.9, 0.9),
            bottomRight = NormalizedPoint(0.9, 0.1),
            bottomLeft = NormalizedPoint(0.1, 0.9)
        )
        assertFalse(DocumentEdgeDetector.isValidConvexQuad(bowtie))

        val collapsed = DocumentQuad(
            topLeft = NormalizedPoint(0.5, 0.5),
            topRight = NormalizedPoint(0.5, 0.5),
            bottomRight = NormalizedPoint(0.5, 0.5),
            bottomLeft = NormalizedPoint(0.5, 0.5)
        )
        assertFalse(DocumentEdgeDetector.isValidConvexQuad(collapsed))
    }

    @Test
    fun detectsSideAngleTrapezoidDocumentAndSmallReceipt() {
        val w = 160
        val h = 120
        val gray = IntArray(w * h) { 74 }
        val chroma = IntArray(w * h) { 26 }

        // Trapezoid paper (top narrower than bottom, simulating angled camera shot)
        for (y in 20 until 104) {
            val t = (y - 20).toDouble() / 84.0
            val leftX = (42.0 - 16.0 * t).toInt()
            val rightX = (118.0 + 18.0 * t).toInt()
            for (x in leftX until rightX) {
                gray[y * w + x] = 228
                chroma[y * w + x] = 8
            }
        }

        val trapResult = DocumentEdgeDetector.analyzeLuminanceChroma(gray, chroma, w, h, 0, false)
        assertTrue("Side-angle trapezoid document should be detected", trapResult.detected)
        assertNotNull(trapResult.corners)
        assertTrue(DocumentEdgeDetector.isValidConvexQuad(trapResult.corners!!))

        // Narrow small receipt (area ~ 8% of frame)
        val rGray = IntArray(w * h) { 68 }
        val rChroma = IntArray(w * h) { 22 }
        for (y in 20 until 102) {
            for (x in 66 until 92) {
                rGray[y * w + x] = 235
                rChroma[y * w + x] = 6
            }
        }
        val receiptResult = DocumentEdgeDetector.analyzeLuminanceChroma(rGray, rChroma, w, h, 0, false)
        assertTrue("Narrow thermal receipt should be detected", receiptResult.detected)
        assertNotNull(receiptResult.corners)
    }
}
