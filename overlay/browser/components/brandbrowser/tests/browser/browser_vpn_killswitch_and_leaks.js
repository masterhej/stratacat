/* Any copyright is dedicated to the Public Domain.
   http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { HttpServer } = ChromeUtils.importESModule("resource://testing-common/httpd.sys.mjs");

let presetGlue;
add_setup(function preserveProfilePreset() {
  presetGlue = useTestPrivacyPresets();
});

add_task(function test_locked_network_preferences() {
  for (const [pref, value] of [
    ["network.webtransport.enabled", false],
    ["network.http.altsvc.enabled", false],
    ["network.http.altsvc.oe", false],
    ["network.early-hints.enabled", false],
    ["network.early-hints.preconnect.enabled", false],
    ["network.dns.disablePrefetchFromHTTPS", true],
    ["network.dns.native_https_query", false],
    ["network.dns.echconfig.enabled", false],
    ["network.http.happy_eyeballs_enabled", false],
    ["security.OCSP.enabled", 0],
    ["security.pki.crlite_mode", 2],
    ["browser.places.speculativeConnect.enabled", false],
    ["browser.urlbar.speculativeConnect.enabled", false],
  ]) {
    ok(Services.prefs.prefIsLocked(pref), pref + " is locked");
    is(typeof value === "number" ? Services.prefs.getIntPref(pref) : Services.prefs.getBoolPref(pref),
      value, pref + " has its anti-leak value");
  }
  ok(!Services.prefs.prefIsLocked("browser.search.suggest.enabled"), "Search suggestions remain configurable");
});

add_task(function test_services_follow_the_active_preset() {
  for (const id of ["open", "airgap"]) {
    presetGlue.applyPrivacyPreset(id);
    for (const key of ["dom.push.enabled", "dom.push.connection.enabled",
      "network.captive-portal-service.enabled", "network.connectivity-service.enabled",
      "browser.safebrowsing.downloads.remote.enabled"]) {
      ok(!Services.prefs.prefIsLocked(key), key + " follows the preset");
      is(Services.prefs.getDefaultBranch("").getBoolPref(key), id === "open", key + " in " + id);
    }
  }
});

async function checkPeerConnections(browser, expected) {
  const results = await SpecialPowers.spawn(browser, [], async () => {
    function probe(win) {
      try {
        new win.RTCPeerConnection().close();
        return "allowed";
      } catch (error) {
        return error.name;
      }
    }
    const results = [probe(content)];
    const blob = content.URL.createObjectURL(new content.Blob(["<!doctype html>"], { type: "text/html" }));
    try {
      for (const [attr, value] of [["src", "about:blank"], ["srcdoc", "<!doctype html>"], ["src", blob]]) {
        const frame = content.document.createElement("iframe");
        const loaded = new Promise(resolve => frame.addEventListener("load", resolve, { once: true }));
        frame.setAttribute(attr, value);
        content.document.body.append(frame);
        await loaded;
        results.push(probe(frame.contentWindow));
        frame.remove();
      }
    } finally {
      content.URL.revokeObjectURL(blob);
    }
    return results;
  });
  Assert.deepEqual(results, Array(4).fill(expected), "WebRTC in main, about:blank, srcdoc and blob documents");
}

function checkDnsStatus(userContextId) {
  return new Promise((resolve, reject) => {
    try {
      Services.dns.asyncResolve("localhost", Ci.nsIDNSService.RESOLVE_TYPE_DEFAULT, 0, null,
        { onLookupComplete(_request, _record, status) { resolve(status); } },
        Services.tm.currentThread, { userContextId });
    } catch (error) {
      if (error.result === undefined) {
        reject(error);
      } else {
        resolve(error.result);
      }
    }
  });
}

add_task(async function test_per_profile_leakage_and_error_page() {
  presetGlue.applyPrivacyPreset("open");
  // Keep the mochitest harness's offline GMP guard active while async tasks run under "open".
  Services.prefs.setBoolPref("media.gmp-manager.updateEnabled", false);
  is(Services.prefs.getBoolPref("network.proxy.allow_hijacking_localhost"), false,
    "The browser disables proxy hijacking of localhost");
  const server = new HttpServer();
  server.registerPathHandler("/page", (_request, response) => {
    response.setHeader("Content-Type", "text/html", false);
    response.write("<!doctype html><title>Profile network checks</title><body></body>");
  });
  let hits = 0;
  server.registerPathHandler("/probe", (_request, response) => {
    hits++;
    response.setHeader("Access-Control-Allow-Origin", "*", false);
    response.setHeader("Cache-Control", "no-store", false);
    response.write("reached");
  });
  server.start(-1);
  registerCleanupFunction(() => new Promise(resolve => server.stop(resolve)));
  const port = server.identity.primaryPort;
  server.identity.add("http", "127.0.0.1", port);
  const page = "http://localhost:" + port + "/page";
  const direct = await testBrand("Direct network control");
  const vpn = await testBrand("VPN leakage checks");
  const catalog = brandService("BrandCatalog");

  // Load a real, same-origin document before binding the second profile to its
  // route. Its live window and newly created descendants must adopt the policy.
  for (const brand of [direct, vpn]) {
    await switchToBrand(brand);
    const tab = brandTab(brand, page);
    gBrowser.selectedTab = tab;
    const browser = tab.linkedBrowser;
    await BrowserTestUtils.browserLoaded(browser, false, page);
    const protectedProfile = brand === vpn;
    if (protectedProfile) {
      await catalog.updateBrand(vpn.uuid, { route: { type: "wireguard", failClosed: true } });
    }
    await checkPeerConnections(browser, protectedProfile ? "SecurityError" : "allowed");
    is(await checkDnsStatus(brand.userContextId),
      protectedProfile ? Cr.NS_ERROR_UNKNOWN_PROXY_HOST : Cr.NS_OK, "DNS uses the caller's profile policy");

    if (protectedProfile) {
      // Even with a usable local HTTP proxy, neither spelling of loopback
      // may bypass the private-network gate. The server can detect a leak.
      await catalog.updateBrand(vpn.uuid, {
        route: { type: "http", host: "127.0.0.1", port, failClosed: true },
      });
    }
    const previousHits = hits;
    const results = await SpecialPowers.spawn(browser, [port], async serverPort => {
      const responses = [];
      for (const host of ["127.0.0.1", "localhost"]) {
        try {
          const response = await content.fetch("http://" + host + ":" + serverPort + "/probe", { cache: "no-store" });
          responses.push(await response.text());
        } catch (error) {
          responses.push(error.name);
        }
      }
      return responses;
    });
    Assert.deepEqual(results, Array(2).fill(protectedProfile ? "TypeError" : "reached"), "Loopback fetch results");
    is(hits - previousHits, protectedProfile ? 0 : 2, "Server sees only the Direct profile's requests");

    if (protectedProfile) {
      // The missing WireGuard configuration deterministically blocks this route.
      await catalog.updateBrand(vpn.uuid, { route: { type: "wireguard", failClosed: true } });
      const attempted = "https://example.invalid/profile-blocked";
      const failed = BrowserTestUtils.waitForErrorPage(browser);
      BrowserTestUtils.startLoadingURIString(browser, attempted);
      await failed;
      await SpecialPowers.spawn(browser, [attempted, brand.name], async (url, name) => {
        const doc = content.document;
        await ContentTaskUtils.waitForCondition(() =>
          doc.getElementById("brandbrowser-kill-switch")?.textContent.includes(name),
        "Localized VPN interstitial rendered in the failed document");
        ok(doc.documentURI.startsWith("about:neterror"), "Gecko retains its neterror document");
        ok(doc.querySelector("#brandbrowser-kill-switch input").checked, "The failed GET can retry after reconnecting");
        is(content.location.href, url, "The location retains the attempted URL");
        is(doc.querySelector("h1").textContent, "Traffic Blocked by VPN Kill Switch — Real IP Protected",
          "Kill switch explains why this profile is blocked");
      });
      is(browser.currentURI.spec, attempted, "Retry and F5 target the attempted navigation");
    }
    await BrowserTestUtils.removeTab(tab);
  }
});

add_task(async function test_per_profile_geolocation_spoofing() {
  const catalog = brandService("BrandCatalog");
  const direct = await testBrand("Direct geolocation control");
  const vpn = await testBrand("VPN geolocation spoofing");
  const server = new HttpServer();
  server.registerPathHandler("/geo", (_request, response) => {
    response.setHeader("Content-Type", "text/html", false);
    response.write("<!doctype html><title>Profile geolocation checks</title>");
  });
  server.start(-1);
  const page = "http://localhost:" + server.identity.primaryPort + "/geo";
  const tabs = [];
  const principals = [];

  async function openProbe(brand) {
    await switchToBrand(brand);
    const tab = brandTab(brand, page);
    tabs.push(tab);
    gBrowser.selectedTab = tab;
    const browser = tab.linkedBrowser;
    await BrowserTestUtils.browserLoaded(browser, false, page);
    const principal = browser.contentPrincipal;
    is(principal.originAttributes.userContextId, brand.userContextId, "Site permission uses the Brand's principal");
    Services.perms.addFromPrincipal(principal, "geo", Services.perms.ALLOW_ACTION);
    principals.push(principal);
    return tab;
  }

  function getPosition(tab) {
    return SpecialPowers.spawn(tab.linkedBrowser, [], () => new Promise(resolve => {
      content.navigator.geolocation.getCurrentPosition(
        ({ coords: { latitude, longitude, accuracy } }) => resolve({ latitude, longitude, accuracy }),
        ({ code }) => resolve({ code }),
        { timeout: 3000 },
      );
    }));
  }

  try {
    // Load the VPN document before binding the route so localhost stays blocked
    // for all new requests once the profile is routed.
    const directTab = await openProbe(direct);
    const vpnTab = await openProbe(vpn);
    await catalog.updateBrand(vpn.uuid, { route: { type: "wireguard", failClosed: true } });
    await catalog.setBrandPrivacy(direct.uuid, { geoEnabled: false, geoSpoofEnabled: false });
    const initial = { latitude: 35.6762, longitude: 139.6503, accuracy: 25 };
    await catalog.setBrandPrivacy(vpn.uuid, {
      geoEnabled: false,
      geoUseNetwork: false,
      geoSpoofEnabled: true,
      geoSpoofLatitude: initial.latitude,
      geoSpoofLongitude: initial.longitude,
      geoSpoofAccuracy: initial.accuracy,
    });

    Assert.deepEqual(await getPosition(vpnTab), initial, "The VPN Brand receives its exact spoofed position");
    await switchToBrand(direct);
    gBrowser.selectedTab = directTab;
    Assert.deepEqual(await getPosition(directTab), { code: 1 }, "The Direct Brand is denied despite its site permission");
    await switchToBrand(vpn);
    gBrowser.selectedTab = vpnTab;

    const browser = vpnTab.linkedBrowser;
    const first = await SpecialPowers.spawn(browser, [], () => new Promise(resolve => {
      const state = content.document.documentElement.dataset;
      const report = result => {
        state.geoWatchResult = JSON.stringify(result);
        resolve(result);
      };
      state.geoWatchId = content.navigator.geolocation.watchPosition(
        ({ coords: { latitude, longitude, accuracy } }) => report({ latitude, longitude, accuracy }),
        ({ code }) => report({ code }),
        { timeout: 3000 },
      );
    }));
    Assert.deepEqual(first, initial, "The watch starts with the VPN Brand's saved coordinates");

    const updated = { latitude: 40.7128, longitude: -74.006, accuracy: 25 };
    await catalog.setBrandPrivacy(vpn.uuid, {
      geoSpoofLatitude: updated.latitude,
      geoSpoofLongitude: updated.longitude,
    });
    const next = await SpecialPowers.spawn(browser, [JSON.stringify(first)], async previous => {
      const state = content.document.documentElement.dataset;
      try {
        await ContentTaskUtils.waitForCondition(
          () => state.geoWatchResult !== previous,
          "The existing geolocation watch receives the live profile update",
        );
        return JSON.parse(state.geoWatchResult);
      } finally {
        content.navigator.geolocation.clearWatch(Number(state.geoWatchId));
      }
    });
    Assert.deepEqual(next, updated, "The active watch updates to the new position without reloading");

    await catalog.setBrandPrivacy(vpn.uuid, { geoSpoofLatitude: null, geoSpoofLongitude: null });
    Assert.deepEqual(await getPosition(vpnTab), { code: 1 }, "Spoofing with missing coordinates fails closed");
  } finally {
    for (const principal of principals) {
      Services.perms.removeFromPrincipal(principal, "geo");
    }
    for (const tab of tabs) {
      await BrowserTestUtils.removeTab(tab);
    }
    await new Promise(resolve => server.stop(resolve));
  }
});
