package com.viciramadhan.viscaner;

import android.os.Bundle;
import android.webkit.WebSettings;
import com.getcapacitor.BridgeActivity;
import com.viciramadhan.viscaner.ads.AdMobPlugin;
import com.viciramadhan.viscaner.billing.PlayBillingPlugin;
import com.viciramadhan.viscaner.camerax.CameraXScannerPlugin;
import com.viciramadhan.viscaner.integrity.PlayIntegrityPlugin;
import com.viciramadhan.viscaner.ocr.MlKitTextRecognitionPlugin;
import com.viciramadhan.viscaner.picker.PhotoPickerPlugin;
import com.viciramadhan.viscaner.restoration.OnnxDocumentRestorationPlugin;
import com.viciramadhan.viscaner.scanner.MlKitDocumentScannerPlugin;
import com.viciramadhan.viscaner.share.ViscanSharePlugin;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(AdMobPlugin.class);
        registerPlugin(CameraXScannerPlugin.class);
        registerPlugin(MlKitDocumentScannerPlugin.class);
        registerPlugin(MlKitTextRecognitionPlugin.class);
        registerPlugin(OnnxDocumentRestorationPlugin.class);
        registerPlugin(PhotoPickerPlugin.class);
        registerPlugin(PlayBillingPlugin.class);
        registerPlugin(PlayIntegrityPlugin.class);
        registerPlugin(ViscanSharePlugin.class);
        super.onCreate(savedInstanceState);

        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebSettings settings = this.bridge.getWebView().getSettings();
            settings.setDomStorageEnabled(true);
            settings.setMediaPlaybackRequiresUserGesture(false);
            settings.setAllowFileAccess(false);
        }
    }
}
