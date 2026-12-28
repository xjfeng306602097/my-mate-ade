// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
package com.mymate.ade;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.SurfaceTexture;
import android.hardware.Camera;
import android.os.Bundle;
import android.view.Gravity;
import android.view.TextureView;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.TextView;

import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** The camera is used only while this private activity is visible. No frame is persisted. */
@SuppressWarnings("deprecation")
public final class ScanActivity extends Activity implements TextureView.SurfaceTextureListener {
    private final ExecutorService decoder = Executors.newSingleThreadExecutor();
    private Camera camera;
    private TextureView preview;
    private TextView instruction;
    private boolean resumed;
    private double aspect;

    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        preview = new TextureView(this);
        preview.setSurfaceTextureListener(this);
        root.addView(preview);
        root.addView(new View(this) {
            final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            @Override protected void onDraw(Canvas c) {
                int w = getWidth(), h = getHeight(), s = Math.round(Math.min(w,h)*0.74f);
                int x = (w-s)/2, y = (h-s)/2;
                paint.setStyle(Paint.Style.FILL);
                paint.setColor(0x7D08081A);
                c.drawRect(0,0,w,y,paint);
                c.drawRect(0,y+s,w,h,paint);
                c.drawRect(0,y,x,y+s,paint);
                c.drawRect(x+s,y,w,y+s,paint);
                paint.setColor(Color.WHITE);
                paint.setStyle(Paint.Style.STROKE);
                paint.setStrokeWidth(dp(2));
                c.drawRoundRect(x,y,x+s,y+s,dp(12),dp(12),paint);
            }
        });
        instruction = new TextView(this);
        instruction.setText("将电脑端的配对二维码放入框内");
        instruction.setTextColor(Color.WHITE);
        instruction.setTextSize(17);
        instruction.setGravity(Gravity.CENTER);
        FrameLayout.LayoutParams header = new FrameLayout.LayoutParams(-1,dp(70),Gravity.TOP);
        header.topMargin = dp(50);
        root.addView(instruction, header);
        Button cancel = new Button(this);
        cancel.setText("取消扫描");
        cancel.setOnClickListener(v -> finish());
        FrameLayout.LayoutParams action = new FrameLayout.LayoutParams(dp(150),dp(54),Gravity.CENTER_HORIZONTAL | Gravity.BOTTOM);
        action.bottomMargin = dp(52);
        root.addView(cancel, action);
        setContentView(root);
    }

    @Override public void onResume() { super.onResume(); resumed = true; start(); }
    @Override public void onPause() { resumed = false; release(); super.onPause(); }
    @Override public void onDestroy() { decoder.shutdownNow(); super.onDestroy(); }
    @Override public void onSurfaceTextureAvailable(SurfaceTexture surface, int w, int h) { start(); }
    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture surface, int w, int h) { crop(); }
    @Override public void onSurfaceTextureUpdated(SurfaceTexture surface) {}
    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) { release(); return true; }

    private void crop() {
        if (aspect <= 0 || preview.getWidth() == 0 || preview.getHeight() == 0) return;
        float factor = (float)(aspect * preview.getHeight() / preview.getWidth());
        Matrix matrix = new Matrix();
        matrix.setScale(Math.max(1, factor), Math.max(1, 1/factor), preview.getWidth()/2f, preview.getHeight()/2f);
        preview.setTransform(matrix);
    }

    private void start() {
        if (!resumed || isFinishing() || camera != null || !preview.isAvailable()) return;
        try {
            Camera.CameraInfo info = new Camera.CameraInfo();
            int index = 0;
            for (; index < Camera.getNumberOfCameras(); index++) {
                Camera.getCameraInfo(index, info);
                if (info.facing == Camera.CameraInfo.CAMERA_FACING_BACK) break;
            }
            if (index == Camera.getNumberOfCameras()) throw new IllegalStateException();
            Camera active = camera = Camera.open(index);
            Camera.Parameters params = active.getParameters();
            Camera.Size best = null;
            for (Camera.Size size : params.getSupportedPreviewSizes()) {
                if (size.width > 1920 || size.height > 1080) continue;
                if (best == null || Math.abs(1280-size.width) < Math.abs(1280-best.width)) best = size;
            }
            if (best != null) params.setPreviewSize(best.width,best.height);
            params.setPreviewFormat(ImageFormat.NV21);
            List<String> modes = params.getSupportedFocusModes();
            if (modes.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE))
                params.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
            else if (modes.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_VIDEO))
                params.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_VIDEO);
            active.setParameters(params);
            int rotation = (info.orientation - getWindowManager().getDefaultDisplay().getRotation()*90 + 360) % 360;
            active.setDisplayOrientation(rotation);
            Camera.Size size = active.getParameters().getPreviewSize();
            aspect = (rotation % 180 == 0) ? (double)size.width/size.height : (double)size.height/size.width;
            crop();
            active.setPreviewTexture(preview.getSurfaceTexture());
            active.startPreview();
            next(active, size.width, size.height);
        } catch (Exception error) { unavailable(); }
    }

    private void next(Camera active, int width, int height) {
        if (active != camera || isFinishing()) return;
        try {
            active.setOneShotPreviewCallback((data, source) -> {
                if (source != camera || decoder.isShutdown()) return;
                decoder.execute(() -> {
                    String value = Decoder.decode(data, width, height);
                    runOnUiThread(() -> {
                        if (source != camera || !resumed || isFinishing()) return;
                        if (value != null) {
                            try {
                                Vault.invitation(value);
                                setResult(RESULT_OK, new Intent().putExtra("invite", value));
                                finish();
                                return;
                            } catch (Exception invalid) {
                                instruction.setText("请扫描 My Mate ADE 的配对二维码");
                            }
                        }
                        preview.postDelayed(() -> next(source, width, height), 80);
                    });
                });
            });
        } catch (RuntimeException error) { unavailable(); }
    }

    private void unavailable() {
        release();
        setResult(RESULT_FIRST_USER);
        finish();
    }
    private void release() {
        Camera current = camera;
        camera = null;
        if (current != null) {
            try { current.stopPreview(); } catch (RuntimeException ignored) {}
            current.release();
        }
    }
}
