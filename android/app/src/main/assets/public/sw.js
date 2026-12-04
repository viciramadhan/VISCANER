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
    "revision": "f4c09298bb66b68005ff0bbba4c40232"
  }, {
    "url": "pwa-512x512.png",
    "revision": "18d93a8e9b7efd1ac7831a573ac7022d"
  }, {
    "url": "pwa-192x192.png",
    "revision": "0a8827d0900293364cd1eeb147fec8de"
  }, {
    "url": "index.html",
    "revision": "d4b7be60873aaf67906ae7a8ad6f41e7"
  }, {
    "url": "icon.svg",
    "revision": "6ab442e24dac02d70283ad48d8efc8c7"
  }, {
    "url": "apple-touch-icon.png",
    "revision": "65405e8027a79e210ad5a53301faa6b1"
  }, {
    "url": "assets/workbox-window.prod.es5-Bd17z0YL.js",
    "revision": null
  }, {
    "url": "assets/web-fQz0N4_i.js",
    "revision": null
  }, {
    "url": "assets/web-_LlK8Dmk.js",
    "revision": null
  }, {
    "url": "assets/web-UfcND7xx.js",
    "revision": null
  }, {
    "url": "assets/web-Cjstqywa.js",
    "revision": null
  }, {
    "url": "assets/purify.es-B_dfWLHp.js",
    "revision": null
  }, {
    "url": "assets/index.es-DbzcJ4jO.js",
    "revision": null
  }, {
    "url": "assets/index-y4krDk-p.css",
    "revision": null
  }, {
    "url": "assets/index-DmL9T9sc.js",
    "revision": null
  }, {
    "url": "assets/html2canvas-BdLhw8ws.js",
    "revision": null
  }, {
    "url": "assets/aistudio/image_a791ec20.png",
    "revision": null
  }, {
    "url": "apple-touch-icon.png",
    "revision": "65405e8027a79e210ad5a53301faa6b1"
  }, {
    "url": "icon.svg",
    "revision": "6ab442e24dac02d70283ad48d8efc8c7"
  }, {
    "url": "pwa-192x192.png",
    "revision": "0a8827d0900293364cd1eeb147fec8de"
  }, {
    "url": "pwa-512x512.png",
    "revision": "18d93a8e9b7efd1ac7831a573ac7022d"
  }, {
    "url": "pwa-maskable-512x512.png",
    "revision": "f4c09298bb66b68005ff0bbba4c40232"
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
