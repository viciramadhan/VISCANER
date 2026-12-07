package com.viciramadhan.viscaner.camerax

import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

data class NormalizedPoint(val x: Double, val y: Double)

data class DocumentQuad(
    val topLeft: NormalizedPoint,
    val topRight: NormalizedPoint,
    val bottomRight: NormalizedPoint,
    val bottomLeft: NormalizedPoint
)

data class DocumentDetectionOutput(
    val detected: Boolean,
    val corners: DocumentQuad?,
    val confidence: Double,
    val areaRatio: Double,
    val meanLuminance: Double,
    val blurScore: Double,
    val guidance: String,
    val message: String,
    val processingTimeMs: Double,
    val rotation: Int
)

/**
 * Pure Kotlin document edge & paper segmentation detector designed for CameraX
 * background ImageAnalysis threads. Zero Android UI dependencies so it can be
 * verified directly via fast JVM unit tests.
 */
object DocumentEdgeDetector {

    private data class CandidateQuad(
        val corners: DocumentQuad,
        val score: Double,
        val area: Double
    )

    fun analyzeLuminanceChroma(
        gray: IntArray,
        chroma: IntArray,
        width: Int,
        height: Int,
        rotationDegrees: Int = 0,
        mirrorHorizontal: Boolean = false
    ): DocumentDetectionOutput {
        val startedNs = System.nanoTime()
        val total = width * height
        if (width < 16 || height < 16 || gray.size < total || chroma.size < total) {
            return DocumentDetectionOutput(
                detected = false,
                corners = null,
                confidence = 0.0,
                areaRatio = 0.0,
                meanLuminance = 0.0,
                blurScore = 0.0,
                guidance = "SEARCHING",
                message = "Frame kamera belum valid.",
                processingTimeMs = elapsedMs(startedNs),
                rotation = normalizeRotation(rotationDegrees)
            )
        }

        val normRot = normalizeRotation(rotationDegrees)

        // 1. Lighting, Laplacian blur variance, and paper-likeness channel in one pass
        var lumSum = 0.0
        var scoreSum = 0.0
        val rawScore = IntArray(total)
        for (i in 0 until total) {
            val lum = gray[i].coerceIn(0, 255)
            val chr = chroma[i].coerceIn(0, 255)
            lumSum += lum
            val ps = (lum - chr * 0.85).roundToInt().coerceIn(0, 255)
            rawScore[i] = ps
            scoreSum += ps
        }
        val meanLuminance = lumSum / total

        var lapSum = 0.0
        var lapSq = 0.0
        var lapCnt = 0
        var y = 2
        while (y < height - 2) {
            val row = y * width
            var x = 2
            while (x < width - 2) {
                val i = row + x
                val lap = (gray[i - width] + gray[i + width] + gray[i - 1] + gray[i + 1] - 4 * gray[i]).toDouble()
                lapSum += lap
                lapSq += lap * lap
                lapCnt++
                x += 2
            }
            y += 2
        }
        val lapMean = lapSum / max(1, lapCnt)
        val blurScore = max(0.0, lapSq / max(1, lapCnt) - lapMean * lapMean)

        // 2. 3x3 box blur to suppress handwriting strokes, spiral bindings, and desk grain
        val smooth = IntArray(total)
        for (sy in 0 until height) {
            for (sx in 0 until width) {
                var acc = 0
                var cnt = 0
                for (dy in -1..1) {
                    val ny = sy + dy
                    if (ny < 0 || ny >= height) continue
                    val nRow = ny * width
                    for (dx in -1..1) {
                        val nx = sx + dx
                        if (nx < 0 || nx >= width) continue
                        acc += rawScore[nRow + nx]
                        cnt++
                    }
                }
                smooth[sy * width + sx] = (acc.toDouble() / cnt).roundToInt()
            }
        }

        val meanScore = scoreSum / total
        var varAcc = 0.0
        for (i in 0 until total) {
            val d = smooth[i] - meanScore
            varAcc += d * d
        }
        val stdScore = sqrt(varAcc / total)

        if (stdScore < 12.0) {
            val (guidance, _) = deriveGuidance(false, 0.0, meanLuminance, blurScore)
            return DocumentDetectionOutput(
                detected = false,
                corners = null,
                confidence = 0.0,
                areaRatio = 0.0,
                meanLuminance = meanLuminance,
                blurScore = blurScore,
                guidance = guidance,
                message = "Kontras kertas dan latar belakang terlalu rendah. Sesuaikan sudut secara manual.",
                processingTimeMs = elapsedMs(startedNs),
                rotation = normRot
            )
        }

        val otsu = computeOtsuThreshold(smooth)
        val candidateThresholds = linkedSetOf(
            otsu,
            min(242, (otsu + stdScore * 0.35).roundToInt()),
            min(242, (meanScore + stdScore * 0.45).roundToInt())
        )

        var best: CandidateQuad? = null
        val mask = ByteArray(total)
        val closedMask = ByteArray(total)

        for (thresh in candidateThresholds) {
            for (i in 0 until total) {
                mask[i] = if (smooth[i] >= thresh) 1 else 0
            }

            // 3x3 morphological closing (dilate then erode)
            closedMask.fill(0)
            for (my in 1 until height - 1) {
                val row = my * width
                for (mx in 1 until width - 1) {
                    val idx = row + mx
                    closedMask[idx] = if (
                        mask[idx].toInt() == 1 ||
                        mask[idx - 1].toInt() == 1 ||
                        mask[idx + 1].toInt() == 1 ||
                        mask[idx - width].toInt() == 1 ||
                        mask[idx + width].toInt() == 1
                    ) 1 else 0
                }
            }
            for (my in 1 until height - 1) {
                val row = my * width
                for (mx in 1 until width - 1) {
                    val idx = row + mx
                    mask[idx] = if (
                        closedMask[idx].toInt() == 1 &&
                        closedMask[idx - 1].toInt() == 1 &&
                        closedMask[idx + 1].toInt() == 1 &&
                        closedMask[idx - width].toInt() == 1 &&
                        closedMask[idx + width].toInt() == 1
                    ) 1 else 0
                }
            }

            val found = findBestQuadFromMask(mask, gray, chroma, width, height, 115.0, 18.0)
            if (found != null && (best == null || found.score > best.score)) {
                best = found
            }
        }

        // Shadow-compensated local illumination fallback (handles documents partially covered by shadows)
        if (best == null || best.score < 0.74) {
            val wideRadius = max(6, min(20, min(width, height) / 7))
            val illum = separableWideBlur(gray, width, height, wideRadius)
            val shadowChannel = IntArray(total)
            var shSum = 0.0
            for (i in 0 until total) {
                val localBoost = 128.0 + (gray[i] - illum[i]) * 1.45
                val combined = (localBoost * 0.62 + gray[i] * 0.45 - chroma[i] * 0.55)
                    .roundToInt()
                    .coerceIn(0, 255)
                shadowChannel[i] = combined
                shSum += combined
            }
            val shMean = shSum / total
            var shVar = 0.0
            for (i in 0 until total) {
                val d = shadowChannel[i] - shMean
                shVar += d * d
            }
            val shStd = sqrt(shVar / total)
            if (shStd >= 9.0) {
                val shOtsu = computeOtsuThreshold(shadowChannel)
                val shThresholds = linkedSetOf(
                    shOtsu,
                    min(238, (shOtsu + shStd * 0.25).roundToInt())
                )
                for (thresh in shThresholds) {
                    for (i in 0 until total) {
                        mask[i] = if (shadowChannel[i] >= thresh) 1 else 0
                    }
                    morphClose3x3(mask, closedMask, width, height)
                    val found = findBestQuadFromMask(mask, gray, chroma, width, height, 96.0, 15.0)
                    if (found != null && (best == null || found.score > best.score)) {
                        best = found
                    }
                }
            }
        }

        if (best == null || best.score < 0.56) {
            val (guidance, _) = deriveGuidance(false, 0.0, meanLuminance, blurScore)
            return DocumentDetectionOutput(
                detected = false,
                corners = null,
                confidence = 0.0,
                areaRatio = 0.0,
                meanLuminance = meanLuminance,
                blurScore = blurScore,
                guidance = guidance,
                message = "Bentuk kertas 4 sisi belum terdeteksi dengan yakin. Gunakan crop manual.",
                processingTimeMs = elapsedMs(startedNs),
                rotation = normRot
            )
        }

        val orientedCorners = orientQuad(best.corners, normRot, mirrorHorizontal)
        val (guidance, message) = deriveGuidance(true, best.area, meanLuminance, blurScore)

        return DocumentDetectionOutput(
            detected = true,
            corners = orientedCorners,
            confidence = best.score,
            areaRatio = best.area,
            meanLuminance = meanLuminance,
            blurScore = blurScore,
            guidance = guidance,
            message = message,
            processingTimeMs = elapsedMs(startedNs),
            rotation = normRot
        )
    }

    fun normalizeRotation(degrees: Int): Int {
        val m = ((degrees % 360) + 360) % 360
        return when (m) {
            90, 180, 270 -> m
            else -> 0
        }
    }

    /**
     * Rotates normalized [0..1, 0..1] sensor coordinates clockwise by rotationDegrees
     * (matching CameraX ImageInfo.rotationDegrees) and optionally mirrors horizontally
     * for front-facing preview alignment.
     */
    fun rotateNormalizedPoint(
        point: NormalizedPoint,
        rotationDegrees: Int,
        mirrorHorizontal: Boolean = false
    ): NormalizedPoint {
        val rot = normalizeRotation(rotationDegrees)
        val rx: Double
        val ry: Double
        when (rot) {
            90 -> {
                rx = 1.0 - point.y
                ry = point.x
            }
            180 -> {
                rx = 1.0 - point.x
                ry = 1.0 - point.y
            }
            270 -> {
                rx = point.y
                ry = 1.0 - point.x
            }
            else -> {
                rx = point.x
                ry = point.y
            }
        }
        val fx = if (mirrorHorizontal) 1.0 - rx else rx
        return NormalizedPoint(fx.coerceIn(0.0, 1.0), ry.coerceIn(0.0, 1.0))
    }

    fun orientQuad(
        quad: DocumentQuad,
        rotationDegrees: Int,
        mirrorHorizontal: Boolean = false
    ): DocumentQuad {
        val rotated = listOf(
            rotateNormalizedPoint(quad.topLeft, rotationDegrees, mirrorHorizontal),
            rotateNormalizedPoint(quad.topRight, rotationDegrees, mirrorHorizontal),
            rotateNormalizedPoint(quad.bottomRight, rotationDegrees, mirrorHorizontal),
            rotateNormalizedPoint(quad.bottomLeft, rotationDegrees, mirrorHorizontal)
        )
        return orderCorners(rotated)
    }

    fun orderCorners(points: List<NormalizedPoint>): DocumentQuad {
        require(points.size == 4) { "Expected exactly 4 corner points." }
        val bySum = points.sortedBy { it.x + it.y }
        val byDiff = points.sortedBy { it.y - it.x }
        return DocumentQuad(
            topLeft = clampPoint(bySum[0]),
            topRight = clampPoint(byDiff[0]),
            bottomRight = clampPoint(bySum[3]),
            bottomLeft = clampPoint(byDiff[3])
        )
    }

    fun polygonArea(pts: List<NormalizedPoint>): Double {
        var area = 0.0
        for (i in pts.indices) {
            val j = (i + 1) % pts.size
            area += pts[i].x * pts[j].y - pts[j].x * pts[i].y
        }
        return abs(area) * 0.5
    }

    fun isValidConvexQuad(quad: DocumentQuad): Boolean {
        val pts = listOf(quad.topLeft, quad.topRight, quad.bottomRight, quad.bottomLeft)
        for (p in pts) {
            if (p.x.isNaN() || p.y.isNaN() || p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0) {
                return false
            }
        }
        if (segmentsIntersect(pts[0], pts[1], pts[2], pts[3]) ||
            segmentsIntersect(pts[1], pts[2], pts[3], pts[0])
        ) {
            return false
        }
        var pos = 0
        var neg = 0
        for (i in 0 until 4) {
            val a = pts[i]
            val b = pts[(i + 1) % 4]
            val c = pts[(i + 2) % 4]
            val cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x)
            if (cross > 1e-6) pos++ else if (cross < -1e-6) neg++
        }
        if (pos != 4 && neg != 4) return false
        return polygonArea(pts) >= 0.025
    }

    private fun deriveGuidance(
        detected: Boolean,
        areaRatio: Double,
        meanLuminance: Double,
        blurScore: Double
    ): Pair<String, String> {
        if (meanLuminance < 52.0) {
            return "IMPROVE LIGHTING" to
                "IMPROVE LIGHTING — Pencahayaan terlalu redup, aktifkan flash atau cari tempat terang."
        }
        if (!detected) {
            return "SEARCHING" to
                "Arahkan kamera agar seluruh sudut kertas terlihat di atas permukaan kontras."
        }
        if (areaRatio < 0.2) {
            return "MOVE CLOSER" to
                "MOVE CLOSER — Dekatkan kamera agar teks dokumen lebih besar dan tajam."
        }
        if (areaRatio > 0.87) {
            return "MOVE AWAY" to
                "MOVE AWAY — Sedikit jauhkan kamera agar keempat tepi kertas tidak terpotong."
        }
        if (blurScore < 38.0) {
            return "HOLD STEADY" to
                "HOLD STEADY — Tahan perangkat hingga fokus kamera tajam."
        }
        return "DOCUMENT DETECTED" to
            "DOCUMENT DETECTED — Tahan posisi sebentar untuk menangkap dokumen."
    }

    private fun clampPoint(p: NormalizedPoint): NormalizedPoint =
        NormalizedPoint(p.x.coerceIn(0.0, 1.0), p.y.coerceIn(0.0, 1.0))

    private fun cross2D(o: NormalizedPoint, a: NormalizedPoint, b: NormalizedPoint): Double =
        (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)

    private fun segmentsIntersect(
        a: NormalizedPoint,
        b: NormalizedPoint,
        c: NormalizedPoint,
        d: NormalizedPoint
    ): Boolean {
        fun ccw(p1: NormalizedPoint, p2: NormalizedPoint, p3: NormalizedPoint): Boolean =
            (p3.y - p1.y) * (p2.x - p1.x) > (p2.y - p1.y) * (p3.x - p1.x)
        return ccw(a, c, d) != ccw(b, c, d) && ccw(a, b, c) != ccw(a, b, d)
    }

    private fun computeOtsuThreshold(values: IntArray): Int {
        val hist = IntArray(256)
        for (v in values) {
            hist[v.coerceIn(0, 255)]++
        }
        val total = values.size.toDouble()
        var sumTotal = 0.0
        for (i in 0 until 256) sumTotal += i * hist[i]

        var sumBg = 0.0
        var weightBg = 0.0
        var maxBetween = -1.0
        var bestThresh = 140

        for (t in 0 until 256) {
            weightBg += hist[t]
            if (weightBg == 0.0) continue
            val weightFg = total - weightBg
            if (weightFg == 0.0) break

            sumBg += t * hist[t]
            val meanBg = sumBg / weightBg
            val meanFg = (sumTotal - sumBg) / weightFg
            val diff = meanBg - meanFg
            val between = weightBg * weightFg * diff * diff
            if (between > maxBetween) {
                maxBetween = between
                bestThresh = t
            }
        }
        return bestThresh
    }

    private fun computeConvexHull(points: List<NormalizedPoint>): List<NormalizedPoint> {
        if (points.size <= 3) return points
        val sorted = points.sortedWith(compareBy<NormalizedPoint> { it.x }.thenBy { it.y })
        val lower = ArrayList<NormalizedPoint>()
        for (p in sorted) {
            while (lower.size >= 2 && cross2D(lower[lower.size - 2], lower[lower.size - 1], p) <= 0.0) {
                lower.removeAt(lower.size - 1)
            }
            lower.add(p)
        }
        val upper = ArrayList<NormalizedPoint>()
        for (i in sorted.size - 1 downTo 0) {
            val p = sorted[i]
            while (upper.size >= 2 && cross2D(upper[upper.size - 2], upper[upper.size - 1], p) <= 0.0) {
                upper.removeAt(upper.size - 1)
            }
            upper.add(p)
        }
        if (lower.isNotEmpty()) lower.removeAt(lower.size - 1)
        if (upper.isNotEmpty()) upper.removeAt(upper.size - 1)
        lower.addAll(upper)
        return lower
    }

    private fun simplifyHullToQuad(hull: List<NormalizedPoint>): List<NormalizedPoint>? {
        if (hull.size < 4) return null
        val poly = ArrayList(hull)
        while (poly.size > 4) {
            var minLoss = Double.POSITIVE_INFINITY
            var removeIdx = 0
            val n = poly.size
            for (i in 0 until n) {
                val prev = poly[(i + n - 1) % n]
                val curr = poly[i]
                val next = poly[(i + 1) % n]
                val triArea = abs(cross2D(prev, curr, next)) * 0.5
                if (triArea < minLoss) {
                    minLoss = triArea
                    removeIdx = i
                }
            }
            poly.removeAt(removeIdx)
        }
        return poly
    }

    private fun morphClose3x3(mask: ByteArray, closedMask: ByteArray, width: Int, height: Int) {
        closedMask.fill(0)
        for (my in 1 until height - 1) {
            val row = my * width
            for (mx in 1 until width - 1) {
                val idx = row + mx
                closedMask[idx] = if (
                    mask[idx].toInt() == 1 ||
                    mask[idx - 1].toInt() == 1 ||
                    mask[idx + 1].toInt() == 1 ||
                    mask[idx - width].toInt() == 1 ||
                    mask[idx + width].toInt() == 1
                ) 1 else 0
            }
        }
        for (my in 1 until height - 1) {
            val row = my * width
            for (mx in 1 until width - 1) {
                val idx = row + mx
                mask[idx] = if (
                    closedMask[idx].toInt() == 1 &&
                    closedMask[idx - 1].toInt() == 1 &&
                    closedMask[idx + 1].toInt() == 1 &&
                    closedMask[idx - width].toInt() == 1 &&
                    closedMask[idx + width].toInt() == 1
                ) 1 else 0
            }
        }
    }

    private fun separableWideBlur(src: IntArray, width: Int, height: Int, radius: Int): IntArray {
        val tmp = DoubleArray(width * height)
        val out = IntArray(width * height)
        for (y in 0 until height) {
            val row = y * width
            var sum = 0.0
            var count = 0
            val initEnd = min(width - 1, radius)
            for (x in 0..initEnd) {
                sum += src[row + x]
                count++
            }
            for (x in 0 until width) {
                tmp[row + x] = sum / max(1, count)
                val addX = x + radius + 1
                if (addX < width) {
                    sum += src[row + addX]
                    count++
                }
                val remX = x - radius
                if (remX >= 0) {
                    sum -= src[row + remX]
                    count--
                }
            }
        }
        for (x in 0 until width) {
            var sum = 0.0
            var count = 0
            val initEnd = min(height - 1, radius)
            for (y in 0..initEnd) {
                sum += tmp[y * width + x]
                count++
            }
            for (y in 0 until height) {
                out[y * width + x] = (sum / max(1, count)).roundToInt()
                val addY = y + radius + 1
                if (addY < height) {
                    sum += tmp[addY * width + x]
                    count++
                }
                val remY = y - radius
                if (remY >= 0) {
                    sum -= tmp[remY * width + x]
                    count--
                }
            }
        }
        return out
    }

    private fun evaluateConvincingQuad(quad: DocumentQuad): Triple<Boolean, Double, Double> {
        val pts = listOf(quad.topLeft, quad.topRight, quad.bottomRight, quad.bottomLeft)
        val area = polygonArea(pts)
        if (area < 0.048 || area > 0.95) return Triple(false, 0.0, area)

        val nearEdgeCount = pts.count { p ->
            p.x < 0.012 || p.x > 0.988 || p.y < 0.012 || p.y > 0.988
        }
        if (nearEdgeCount == 4 && area > 0.89) return Triple(false, 0.0, area)
        if (!isValidConvexQuad(quad)) return Triple(false, 0.0, area)

        val sideLengths = DoubleArray(4)
        var anglePenalty = 0.0
        for (i in 0 until 4) {
            val prev = pts[(i + 3) % 4]
            val curr = pts[i]
            val next = pts[(i + 1) % 4]
            val v1x = prev.x - curr.x
            val v1y = prev.y - curr.y
            val v2x = next.x - curr.x
            val v2y = next.y - curr.y
            val len1 = hypot(v1x, v1y)
            val len2 = hypot(v2x, v2y)
            sideLengths[i] = len2
            if (len1 < 0.075 || len2 < 0.075) return Triple(false, 0.0, area)
            val cos = ((v1x * v2x + v1y * v2y) / (len1 * len2)).coerceIn(-1.0, 1.0)
            val deg = acos(cos) * 180.0 / Math.PI
            if (deg < 34.0 || deg > 146.0) return Triple(false, 0.0, area)
            anglePenalty += abs(90.0 - deg) / 90.0
        }

        val horizRatio = max(sideLengths[0], sideLengths[2]) / max(1e-4, min(sideLengths[0], sideLengths[2]))
        val vertRatio = max(sideLengths[1], sideLengths[3]) / max(1e-4, min(sideLengths[1], sideLengths[3]))
        if (horizRatio > 2.6 || vertRatio > 2.6) return Triple(false, 0.0, area)

        val rectangularity = max(0.0, 1.0 - anglePenalty / 4.0)
        val areaTerm = min(1.0, area / 0.55)
        val score = min(0.99, areaTerm * 0.48 + rectangularity * 0.52)
        return Triple(score >= 0.42, score, area)
    }

    private fun findBestQuadFromMask(
        mask: ByteArray,
        gray: IntArray,
        chroma: IntArray,
        w: Int,
        h: Int,
        minMeanInside: Double = 115.0,
        minContrastDelta: Double = 18.0
    ): CandidateQuad? {
        val totalPixels = w * h
        val visited = ByteArray(totalPixels)
        val queue = IntArray(totalPixels)
        var best: CandidateQuad? = null

        for (start in 0 until totalPixels) {
            if (mask[start].toInt() == 0 || visited[start].toInt() != 0) continue

            var head = 0
            var tail = 0
            queue[tail++] = start
            visited[start] = 1

            var count = 0
            var lumSum = 0.0
            var chromaSum = 0.0
            var touchTop = false
            var touchBottom = false
            var touchLeft = false
            var touchRight = false
            val boundaryPts = ArrayList<NormalizedPoint>()

            while (head < tail) {
                val idx = queue[head++]
                val x = idx % w
                val y = idx / w
                count++
                lumSum += gray[idx]
                chromaSum += chroma[idx]

                if (x <= 1) touchLeft = true
                if (x >= w - 2) touchRight = true
                if (y <= 1) touchTop = true
                if (y >= h - 2) touchBottom = true

                var isBoundary = x == 0 || y == 0 || x == w - 1 || y == h - 1

                if (x > 0) {
                    val nIdx = idx - 1
                    if (mask[nIdx].toInt() == 1) {
                        if (visited[nIdx].toInt() == 0) {
                            visited[nIdx] = 1
                            queue[tail++] = nIdx
                        }
                    } else isBoundary = true
                }
                if (x < w - 1) {
                    val nIdx = idx + 1
                    if (mask[nIdx].toInt() == 1) {
                        if (visited[nIdx].toInt() == 0) {
                            visited[nIdx] = 1
                            queue[tail++] = nIdx
                        }
                    } else isBoundary = true
                }
                if (y > 0) {
                    val nIdx = idx - w
                    if (mask[nIdx].toInt() == 1) {
                        if (visited[nIdx].toInt() == 0) {
                            visited[nIdx] = 1
                            queue[tail++] = nIdx
                        }
                    } else isBoundary = true
                }
                if (y < h - 1) {
                    val nIdx = idx + w
                    if (mask[nIdx].toInt() == 1) {
                        if (visited[nIdx].toInt() == 0) {
                            visited[nIdx] = 1
                            queue[tail++] = nIdx
                        }
                    } else isBoundary = true
                }

                if (isBoundary) {
                    boundaryPts.add(NormalizedPoint(x.toDouble() / w, y.toDouble() / h))
                }
            }

            val compAreaRatio = count.toDouble() / totalPixels
            if (compAreaRatio < 0.045 || compAreaRatio > 0.92) continue
            if (touchTop && touchBottom && touchLeft && touchRight && compAreaRatio > 0.72) continue
            if (boundaryPts.size < 16) continue

            val hull = computeConvexHull(boundaryPts)
            val quadPts = simplifyHullToQuad(hull) ?: continue
            val ordered = orderCorners(quadPts)
            val (valid, geomScore, area) = evaluateConvincingQuad(ordered)
            if (!valid) continue

            val fillRatio = compAreaRatio / max(0.001, area)
            if (fillRatio < 0.60 || fillRatio > 1.08) continue

            val meanInside = lumSum / count
            val meanChroma = chromaSum / count
            if (meanInside < minMeanInside || meanChroma > 62.0) continue

            var outsideSum = 0.0
            var outsideCount = 0
            val step = max(2, floor(min(w, h) / 48.0).toInt())
            var oy = 0
            while (oy < h) {
                var ox = 0
                while (ox < w) {
                    val oIdx = oy * w + ox
                    if (mask[oIdx].toInt() == 0) {
                        outsideSum += gray[oIdx]
                        outsideCount++
                    }
                    ox += step
                }
                oy += step
            }
            val meanOutside = if (outsideCount > 0) outsideSum / outsideCount else meanInside
            val contrastDelta = meanInside - meanOutside
            if (contrastDelta < minContrastDelta) continue

            val contrastScore = min(1.0, contrastDelta / 65.0)
            val fillScore = min(1.0, fillRatio)
            val combinedScore = min(
                0.99,
                geomScore * 0.45 + fillScore * 0.35 + contrastScore * 0.2
            )
            if (best == null || combinedScore > best.score) {
                best = CandidateQuad(ordered, combinedScore, area)
            }
        }

        return best
    }

    private fun elapsedMs(startedNs: Long): Double =
        ((System.nanoTime() - startedNs) / 1_000_000.0)
}
