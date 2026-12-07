package com.aidocumentscanner.app;

import android.os.Bundle;
import android.webkit.WebSettings;
import com.aidocumentscanner.app.camerax.CameraXScannerPlugin;
import com.aidocumentscanner.app.restoration.OnnxDocumentRestorationPlugin;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(CameraXScannerPlugin.class);
        registerPlugin(OnnxDocumentRestorationPlugin.class);
        super.onCreate(savedInstanceState);

        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebSettings settings = this.bridge.getWebView().getSettings();
            settings.setDomStorageEnabled(true);
            settings.setMediaPlaybackRequiresUserGesture(false);
            settings.setAllowFileAccess(false);
        }
    }
}
