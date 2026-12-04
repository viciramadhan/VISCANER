/**
 * Copyright 2018 Google Inc. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *     http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// If the loader is already loaded, just stop.
if (!self.define) {
  let registry = {};

  // Used for `eval` and `importScripts` where we can't get script URL by other means.
  // In both cases, it's safe to use a global var because those functions are synchronous.
  let nextDefineUri;

  const singleRequire = (uri, parentUri) => {
    uri = new URL(uri + ".js", parentUri).href;
    return registry[uri] || (
      
        new Promise(resolve => {
          if ("document" in self) {
            const script = document.createElement("script");
            script.src = uri;
            script.onload = resolve;
            document.head.appendChild(script);
          } else {
            nextDefineUri = uri;
            importScripts(uri);
            resolve();
          }
        })
      
      .then(() => {
        let promise = registry[uri];
        if (!promise) {
          throw new Error(`Module ${uri} didn’t register its module`);
        }
        return promise;
      })
    );
  };

  self.define = (depsNames, factory) => {
    const uri = nextDefineUri || ("document" in self ? document.currentScript.src : "") || location.href;
    if (registry[uri]) {
      // Module is already loading or loaded.
      return;
    }
    let exports = {};
    const require = depUri => singleRequire(depUri, uri);
    const specialDeps = {
      module: { uri },
      exports,
      require
    };
    registry[uri] = Promise.all(depsNames.map(
      depName => specialDeps[depName] || require(depName)
    )).then(deps => {
      factory(...deps);
      return exports;
    });
  };
}
define(['./workbox-afac4cd2'], (function (workbox) { 'use strict';

  self.skipWaiting();
  workbox.clientsClaim();
  /**
   * The precacheAndRoute() method efficiently caches and responds to
   * requests for URLs in the manifest.
   * See https://goo.gl/S9QRab
   */
  workbox.precacheAndRoute([{
    "url": "pwa-maskable-512x512.png",
    "revision": "6c79bbdd24c8bb175ea44bd998562ae3"
  }, {
    "url": "pwa-512x512.png",
    "revision": "ca735993fc8698c47f07dcab3f26a482"
  }, {
    "url": "pwa-192x192.png",
    "revision": "8e5000f00ad581c810980ded58e4a1af"
  }, {
    "url": "index.html",
    "revision": "41bf20f4eceda004a3a8fa33de99e60c"
  }, {
    "url": "icon.svg",
    "revision": "903229abf24f808414b5c6acccec60f8"
  }, {
    "url": "apple-touch-icon.png",
    "revision": "e3dc102542941fbc2ac58da231af8bd9"
  }, {
    "url": "assets/workbox-window.prod.es5-Bd17z0YL.js",
    "revision": null
  }, {
    "url": "assets/web-V6IUQIrR.js",
    "revision": null
  }, {
    "url": "assets/web-MsXvEP-3.js",
    "revision": null
  }, {
    "url": "assets/web-DSA2Px1d.js",
    "revision": null
  }, {
    "url": "assets/web-CS_bKj25.js",
    "revision": null
  }, {
    "url": "assets/purify.es-B_dfWLHp.js",
    "revision": null
  }, {
    "url": "assets/index.es-7o0LLWm0.js",
    "revision": null
  }, {
    "url": "assets/index-DX9-tMed.js",
    "revision": null
  }, {
    "url": "assets/index-CwqXdW6u.css",
    "revision": null
  }, {
    "url": "assets/html2canvas-QLhBxmSB.js",
    "revision": null
  }, {
    "url": "assets/aistudio/image_a791ec20.png",
    "revision": null
  }, {
    "url": "apple-touch-icon.png",
    "revision": "e3dc102542941fbc2ac58da231af8bd9"
  }, {
    "url": "icon.svg",
    "revision": "903229abf24f808414b5c6acccec60f8"
  }, {
    "url": "pwa-192x192.png",
    "revision": "8e5000f00ad581c810980ded58e4a1af"
  }, {
    "url": "pwa-512x512.png",
    "revision": "ca735993fc8698c47f07dcab3f26a482"
  }, {
    "url": "pwa-maskable-512x512.png",
    "revision": "6c79bbdd24c8bb175ea44bd998562ae3"
  }, {
    "url": "manifest.webmanifest",
    "revision": "f598752a241c3efa32705878f745e8da"
  }], {});
  workbox.cleanupOutdatedCaches();
  workbox.registerRoute(new workbox.NavigationRoute(workbox.createHandlerBoundToURL("index.html"), {
    denylist: [/^\/api\//]
  }));
  workbox.registerRoute(/\/vendor\/opencv\.js$/i, new workbox.CacheFirst({
    "cacheName": "local-opencv-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 2,
      maxAgeSeconds: 7776000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');
  workbox.registerRoute(/^https:\/\/(docs\.opencv\.org|cdn\.jsdelivr\.net)\/.*opencv\.js$/i, new workbox.CacheFirst({
    "cacheName": "cdn-opencv-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 2,
      maxAgeSeconds: 7776000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');
  workbox.registerRoute(/^https:\/\/fonts\.googleapis\.com\/.*/i, new workbox.CacheFirst({
    "cacheName": "google-fonts-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 10,
      maxAgeSeconds: 31536000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');
  workbox.registerRoute(/^https:\/\/fonts\.gstatic\.com\/.*/i, new workbox.CacheFirst({
    "cacheName": "gstatic-fonts-cache",
    plugins: [new workbox.ExpirationPlugin({
      maxEntries: 10,
      maxAgeSeconds: 31536000
    }), new workbox.CacheableResponsePlugin({
      statuses: [0, 200]
    })]
  }), 'GET');

}));
