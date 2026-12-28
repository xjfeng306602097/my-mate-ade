// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.ReaderException;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;

final class Decoder {
    static String decode(byte[] nv21, int width, int height) {
        if (nv21 == null || nv21.length < width * height) return null;
        PlanarYUVLuminanceSource y = new PlanarYUVLuminanceSource(nv21, width, height, 0, 0, width, height, false);
        try {
            // Dense codes can produce false finder patterns in one scan direction.
            // Reuse the binarized frame instead of converting the camera preview four times.
            BinaryBitmap frame = new BinaryBitmap(new HybridBinarizer(y));
            BitMatrix bits = frame.getBlackMatrix();
            QRCodeReader reader = new QRCodeReader();
            for (int attempt = 0; attempt < 4; attempt++) {
                try { return reader.decode(frame).getText(); }
                catch (ReaderException missed) {
                    if (attempt == 0 || attempt == 2) bits.rotate180();
                    else if (attempt == 1) bits.rotate90();
                }
            }
            return null;
        } catch (ReaderException | RuntimeException missed) { return null; }
    }
}
