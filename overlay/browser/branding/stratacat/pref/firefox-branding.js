// Branding, first-run, update, and terms-of-use surfaces stay quiet.
pref("startup.homepage_override_url", "");
pref("startup.homepage_welcome_url", "");
pref("startup.homepage_welcome_url.additional", "");
pref("app.releaseNotesURL", "");
pref("app.releaseNotesURL.aboutDialog", "");
pref("browser.startup.homepage_override.mstone", "ignore");
pref("browser.aboutwelcome.enabled", false);
pref("browser.startup.upgradeDialog.enabled", false);
pref("browser.messaging-system.whatsNewPanel.enabled", false);
pref("browser.uitour.enabled", false);
pref("browser.uitour.url", "");
pref("browser.shell.checkDefaultBrowser", false);
pref("browser.preonboarding.enabled", false);
pref("termsofuse.bypassNotification", true);
pref("default-browser-agent.enabled", false);
pref("browser.tabs.insertRelatedAfterCurrent", false);
pref("browser.compactmode.show", true);
pref("browser.uidensity", 1);
pref("extensions.installDistroAddons", true);

// Container isolation and shared-workstation defaults.
pref("privacy.userContext.enabled", true);
pref("privacy.userContext.ui.enabled", true);
pref("permissions.isolateBy.userContext", true);
pref("places.history.enabled", false);
pref("layout.css.visited_links_enabled", false);
pref("signon.autofillForms", false);
pref("signon.rustMirror.enabled", false);
pref("services.sync.engine.passwords", false);

// Shared-password storage remains available; only automatic form filling is off.
pref("signon.management.page.breach-alerts.enabled", false);
pref("extensions.formautofill.addresses.enabled", false);
pref("extensions.formautofill.creditCards.enabled", false);

// Use the system DNS resolver and limit WebRTC address exposure.
pref("network.trr.mode", 5);
pref("media.peerconnection.ice.no_host", true);
pref("media.peerconnection.ice.default_address_only", true);
pref("media.peerconnection.ice.proxy_only_if_behind_proxy", true);

pref("browser.backup.enabled", false);
pref("browser.backup.archive.enabled", false);
pref("browser.backup.restore.enabled", false);
pref("browser.backup.scheduled.enabled", false);

// Disable desktop telemetry, Glean/usage upload, coverage, and crash-report transmission.
pref("datareporting.healthreport.uploadEnabled", false);
pref("datareporting.healthreport.service.enabled", false);
pref("datareporting.policy.dataSubmissionEnabled", false);
pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);
pref("datareporting.usage.uploadEnabled", false);
pref("toolkit.telemetry.enabled", false);
pref("toolkit.telemetry.unified", false);
pref("toolkit.telemetry.server", "data:,");
pref("toolkit.telemetry.server_owner", "");
pref("toolkit.telemetry.archive.enabled", false);
pref("toolkit.telemetry.bhrPing.enabled", false);
pref("toolkit.telemetry.healthping.enabled", false);
pref("toolkit.telemetry.cachedClientID", "");
pref("toolkit.telemetry.previousBuildID", "");
pref("toolkit.telemetry.firstShutdownPing.enabled", false);
pref("toolkit.telemetry.newProfilePing.enabled", false);
pref("toolkit.telemetry.shutdownPingSender.enabled", false);
pref("toolkit.telemetry.shutdownPingSender.enabledFirstSession", false);
pref("toolkit.telemetry.updatePing.enabled", false);
pref("toolkit.telemetry.reportingpolicy.firstRun", false);
pref("toolkit.telemetry.hybridContent.enabled", false);
pref("toolkit.telemetry.coverage.opt-out", true);
pref("toolkit.coverage.opt-out", true);
pref("toolkit.coverage.enabled", false);
pref("toolkit.coverage.endpoint.base", "");
pref("toolkit.crashreporter.infoURL", "");
pref("breakpad.reportURL", "");
pref("browser.tabs.crashReporting.sendReport", false);
pref("browser.crashReports.unsubmittedCheck.autoSubmit2", false);
pref("browser.crashReports.unsubmittedCheck.enabled", false);
pref("browser.ping-centre.telemetry", false);
pref("browser.send_pings", false);
pref("security.protectionspopup.recordEventTelemetry", false);
pref("dom.security.unexpected_system_load_telemetry_enabled", false);
pref("browser.search.serpEventTelemetryCategorization.enabled", false);

// Disable Activity Stream, PingCentre, discovery, region, and remote-search telemetry traffic.
pref("browser.newtabpage.activity-stream.telemetry", false);
pref("browser.newtabpage.activity-stream.feeds.telemetry", false);
pref("browser.newtabpage.activity-stream.telemetry.ping.endpoint", "");
pref("browser.newtabpage.activity-stream.telemetry.structuredIngestion.endpoint", "");
pref("browser.newtabpage.activity-stream.telemetry.utag.endpoint", "");
pref("browser.newtabpage.activity-stream.discoverystream.endpoints", "");
pref("browser.region.update.enabled", false);
pref("browser.region.network.url", "");
pref("browser.search.geoip.url", "");
pref("browser.search.geoSpecificDefaults", false);
pref("browser.aboutHomeSnippets.updateUrl", "");

// Normandy, Shield studies, Nimbus rollouts, Firefox Labs, and messaging experiments stay off.
pref("app.normandy.enabled", false);
pref("app.normandy.api_url", "");
pref("app.normandy.dev_mode", false);
pref("app.normandy.first_run", false);
pref("app.shield.optoutstudies.enabled", false);
pref("nimbus.rollouts.enabled", false);
pref("nimbus.labs.enabled", false);
pref("nimbus.telemetry.targetingContextEnabled", false);
pref("nimbus.debug", false);
pref("messaging-system.rsexperimentloader.enabled", false);
pref("messaging-system.rsexperimentloader.collection_id", "");
pref("browser.preferences.experimental", false);
pref("browser.preferences.experimental.hidden", true);
pref("browser.preferences.moreFromMozilla", false);
pref("browser.settings-redesign.promo.dismissed", true);

// Disable the machine-learning runtime and every AI feature surface.
pref("browser.preferences.aiControls", false);
pref("browser.ai.control.default", "blocked");
pref("browser.ai.control.sidebarChatbot", "blocked");
pref("browser.ai.control.smartTabGroups", "blocked");
pref("browser.ai.control.linkPreviewKeyPoints", "blocked");
pref("browser.ai.control.smartWindow", "blocked");
pref("browser.ai.control.pdfjsAltText", "blocked");
pref("browser.ai.control.translations", "blocked");
pref("browser.ai.control.speechRecognition", "blocked");
pref("browser.ai.control.generatedWidgets", "blocked");
pref("browser.ml.enable", false);
pref("browser.ml.modelHubRootUrl", "");
pref("browser.ml.modelHubUrlTemplate", "");
pref("browser.ml.chat.enabled", false);
pref("browser.ml.chat.provider", "");
pref("browser.ml.chat.sidebar", false);
pref("browser.ml.chat.page", false);
pref("browser.ml.chat.menu", false);
pref("browser.ml.chat.shortcuts", false);
pref("browser.ml.chat.shortcuts.custom", false);
pref("browser.ml.chat.shortcuts.smartwindow", false);
pref("browser.ml.linkPreview.enabled", false);
pref("browser.ml.linkPreview.optin", false);
pref("browser.ml.linkPreview.labs", 0);
pref("browser.ml.pageAssist.enabled", false);
pref("browser.smartwindow.enabled", false);
pref("browser.smartwindow.isDefaultWindow", false);
pref("browser.smartwindow.memories.generateFromConversation", false);
pref("browser.smartwindow.memories.generateFromHistory", false);
pref("browser.tabs.groups.smart.enabled", false);
pref("browser.tabs.groups.smart.userEnabled", false);
pref("browser.tabs.groups.smart.optin", false);
pref("browser.widgets.generated.enabled", false);
pref("places.semanticHistory.smartwindow.featureGate", false);
pref("extensions.ml.enabled", false);
pref("pdfjs.enableAltText", false);
pref("pdfjs.enableAltTextModelDownload", false);
pref("pdfjs.enableGuessAltText", false);
pref("browser.translations.enable", false);
pref("browser.translations.automaticallyPopup", false);
pref("extensions.translations.disabled", true);

// Firefox Accounts and Sync are not part of the solo-operator workflow.
pref("identity.fxaccounts.enabled", false);
pref("identity.fxaccounts.toolbar.enabled", false);
pref("identity.fxaccounts.toolbar.defaultVisible", false);
pref("identity.fxaccounts.toolbar.pxiToolbarEnabled", false);
pref("services.sync.enabled", false);

// Pocket, shopping/review checker, VPN promotion, and Mozilla product promotion stay off.
pref("extensions.pocket.enabled", false);
pref("extensions.pocket.site", "");
pref("extensions.pocket.api", "");
pref("extensions.pocket.oAuthConsumerKey", "");
pref("browser.shopping.experience2023.enabled", false);
pref("browser.shopping.experience2023.active", false);
pref("browser.shopping.experience2023.ads.enabled", false);
pref("browser.shopping.experience2023.ads.userEnabled", false);
pref("browser.shopping.experience2023.autoOpen.enabled", false);
pref("browser.shopping.experience2023.autoOpen.userEnabled", false);
pref("browser.shopping.experience2023.integratedSidebar", false);
pref("browser.shopping.experience2023.survey.enabled", false);
pref("browser.vpn_promo.enabled", false);
pref("browser.promo.focus.enabled", false);
pref("browser.ipProtection.enabled", false);
pref("browser.ipProtection.autoStartEnabled", false);
pref("browser.contentblocking.report.lockwise.enabled", false);
pref("browser.contentblocking.report.hide_vpn_banner", true);
pref("browser.contentblocking.report.vpn.enabled", false);
pref("browser.contentblocking.report.show_mobile_app", false);

// Use the standard Firefox User-Agent for addons.mozilla.org and social platforms.
pref("general.useragent.compatMode.firefox", true);

// Keep AMO installs available; only suppress Mozilla discovery and recommendation surfaces.
pref("browser.discovery.enabled", false);
pref("browser.discovery.containers.enabled", false);
pref("browser.discovery.sites", "");
pref("extensions.getAddons.showPane", false);
pref("extensions.htmlaboutaddons.recommendations.enabled", false);
pref("extensions.htmlaboutaddons.local_model_management", false);

// Enable search and local address bar suggestions while defaulting Quick Suggest off.
pref("browser.search.suggest.enabled", true);
pref("browser.search.visualSearch.featureGate", true);
pref("browser.urlbar.suggest.searches", true);
pref("browser.urlbar.suggest.history", true);
pref("browser.urlbar.suggest.bookmark", true);
pref("browser.urlbar.suggest.openpage", true);
pref("browser.urlbar.suggest.engines", true);
pref("browser.urlbar.suggest.quicksuggest.nonsponsored", false);
pref("browser.urlbar.suggest.quicksuggest.sponsored", false);
pref("browser.urlbar.suggest.quicksuggest.all", false);
pref("browser.urlbar.suggest.topsites", false);
pref("browser.urlbar.suggest.quickactions", false);
pref("browser.urlbar.suggest.addons", false);
pref("browser.urlbar.suggest.amp", false);
pref("browser.urlbar.suggest.flightStatus", false);
pref("browser.urlbar.suggest.importantDates", false);
pref("browser.urlbar.suggest.market", false);
pref("browser.urlbar.suggest.mdn", false);
pref("browser.urlbar.suggest.pocket", false);
pref("browser.urlbar.suggest.realtimeOptIn", false);
pref("browser.urlbar.suggest.recentsearches", false);
pref("browser.urlbar.suggest.remotetab", false);
pref("browser.urlbar.suggest.sports", false);
pref("browser.urlbar.suggest.temporal", false);
pref("browser.urlbar.suggest.temporal.seasonal", false);
pref("browser.urlbar.suggest.trending", false);
pref("browser.urlbar.suggest.weather", false);
pref("browser.urlbar.suggest.wikipedia", false);
pref("browser.urlbar.suggest.yelp", false);
pref("browser.urlbar.suggest.yelpRealtime", false);
pref("browser.urlbar.quicksuggest.enabled", false);
pref("browser.urlbar.quicksuggest.online.available", false);
pref("browser.urlbar.quicksuggest.online.enabled", false);
pref("browser.urlbar.addons.featureGate", false);
pref("browser.urlbar.amp.featureGate", false);
pref("browser.urlbar.fakespot.featureGate", false);
pref("browser.urlbar.flightStatus.featureGate", false);
pref("browser.urlbar.importantDates.featureGate", false);
pref("browser.urlbar.market.featureGate", false);
pref("browser.urlbar.mdn.featureGate", false);
pref("browser.urlbar.pocket.featureGate", false);
pref("browser.urlbar.recentsearches.featureGate", false);
pref("browser.urlbar.sports.featureGate", false);
pref("browser.urlbar.temporal.featureGate", false);
pref("browser.urlbar.trending.featureGate", false);
pref("browser.urlbar.weather.featureGate", false);
pref("browser.urlbar.wikipedia.featureGate", false);
pref("browser.urlbar.yelp.featureGate", false);
pref("browser.urlbar.yelpRealtime.featureGate", false);
pref("browser.urlbar.merino.endpointURL", "");
pref("browser.urlbar.merino.clientVariants", "");
pref("browser.urlbar.merino.providers", "");
pref("browser.urlbar.merino.ohttpConfigURL", "");
pref("browser.urlbar.merino.ohttpRelayURL", "");
pref("browser.urlbar.merino.weather.reportEndpointURL", "");
pref("browser.urlbar.merino.weather.hourlyEndpointURL", "");
pref("browser.urlbar.groupLabels.enabled", false);
pref("browser.search.update", false);

// Automatic session restore is the default. Fresh profiles, or profiles with
// session restore disabled, open chrome://browser/content/blanktab.html
// instead of Firefox Home.
pref("browser.startup.page", 3);
pref("browser.startup.homepage", "chrome://browser/content/blanktab.html");
pref("browser.startup.homepage.abouthome_cache.enabled", false);
pref("browser.newtabpage.enabled", false);
pref("browser.newtabpage.activity-stream.showSearch", false);
pref("browser.newtabpage.activity-stream.feeds.topsites", false);
pref("browser.newtabpage.activity-stream.feeds.section.topstories", false);
pref("browser.newtabpage.activity-stream.feeds.system.topstories", false);
pref("browser.newtabpage.activity-stream.feeds.section.topstories.options", "{\"hidden\":true}");
pref("browser.newtabpage.activity-stream.feeds.section.highlights", false);
pref("browser.newtabpage.activity-stream.feeds.snippets", false);
pref("browser.newtabpage.activity-stream.section.highlights.includeBookmarks", false);
pref("browser.newtabpage.activity-stream.section.highlights.includeDownloads", false);
pref("browser.newtabpage.activity-stream.section.highlights.includePocket", false);
pref("browser.newtabpage.activity-stream.section.highlights.includeVisited", false);
pref("browser.newtabpage.activity-stream.showSponsored", false);
pref("browser.newtabpage.activity-stream.showSponsoredTopSites", false);
pref("browser.newtabpage.activity-stream.system.showSponsored", false);
pref("browser.newtabpage.activity-stream.unifiedAds.adsFeed.enabled", false);
pref("browser.newtabpage.activity-stream.discoverystream.enabled", false);
pref("browser.newtabpage.activity-stream.default.sites", "");
pref("browser.newtabpage.activity-stream.improvesearch.topSiteSearchShortcuts", false);
pref("browser.newtabpage.activity-stream.showWeather", false);
pref("browser.newtabpage.activity-stream.system.showWeather", false);
pref("browser.newtabpage.activity-stream.widgets.enabled", false);
pref("browser.newtabpage.activity-stream.widgets.system.enabled", false);
pref("browser.newtabpage.activity-stream.widgets.weather.enabled", false);
pref("browser.newtabpage.activity-stream.widgets.system.weather.enabled", false);
pref("browser.newtabpage.activity-stream.widgets.system.weatherForecast.enabled", false);
pref("browser.newtabpage.activity-stream.widgets.system.lists.enabled", false);
pref("browser.newtabpage.activity-stream.widgets.system.focusTimer.enabled", false);
pref("browser.newtabpage.activity-stream.asrouter.providers.cfr", "{}");
pref("browser.newtabpage.activity-stream.asrouter.providers.cfr-fxa", "{}");
pref("browser.newtabpage.activity-stream.asrouter.providers.message-groups", "{}");
pref("browser.newtabpage.activity-stream.asrouter.providers.messaging-experiments", "{}");
pref("browser.newtabpage.activity-stream.asrouter.providers.snippets", "{}");
pref("browser.newtabpage.activity-stream.asrouter.providers.whats-new-panel", "{}");
pref("browser.newtabpage.activity-stream.asrouter.useRemoteL10n", false);
pref("browser.newtabpage.activity-stream.asrouter.userprefs.cfr.addons", false);
pref("browser.newtabpage.activity-stream.asrouter.userprefs.cfr.features", false);
pref("browser.topsites.useRemoteSetting", false);
pref("browser.firefox-view.feature-tour", "{\"screen\":\"\",\"complete\":true}");

// Disable the Firefox sidebar and Picture-in-Picture.
pref("stratacat.sidebar.disabled", true);
pref("sidebar.revamp", false);
pref("sidebar.verticalTabs", false);
pref("sidebar.visibility", "hide-sidebar");
pref("sidebar.main.tools", "");
pref("sidebar.notification.badge.aichat", false);
pref("media.videocontrols.picture-in-picture.enabled", false);
pref("media.videocontrols.picture-in-picture.video-toggle.enabled", false);
pref("media.videocontrols.picture-in-picture.enable-when-switching-tabs.enabled", false);

// Disable Mozilla connectivity probes while leaving normal networking and operator VPNs intact.
pref("network.connectivity-service.enabled", false);
pref("network.captive-portal-service.enabled", false);
pref("captivedetect.canonicalURL", "");

pref("browser.contentblocking.category", "standard");

pref("extensions.activeThemeID", "stratacat@cyberfracture.com");

pref("stratacat.guard_containers", true);
pref("stratacat.lastAccent", "#7c5cff");
pref("stratacat.tabsOnBottom", true);
pref("stratacat.singleProfileMode", false);
pref("stratacat.unloader.enabled", false);
pref("stratacat.memory.profile", "standard");
pref("stratacat.version", "1.6.2");

// First window and background services start with the Airgap profile.
pref("stratacat.privacy.preset", "airgap");
pref("stratacat.privacy.onboardingCompleted", false);
pref("stratacat.referer.defaultMode", 1);
pref("stratacat.referer.defaultCustomOrigin", "");
pref("extensions.blocklist.enabled", true);
pref("security.pki.crlite_mode", 2);
pref("telemetry.fog.test.localhost_port", -1);
pref("services.settings.verify_signature", true);
pref("xpinstall.signatures.required", true);
pref("stratacat.remoteSettings.enabled", false);
pref("stratacat.remoteSettings.allowedCollections", "");
pref("services.settings.server", "https://remote-settings.stratacat.invalid/v1");
pref("services.settings.poll_interval", -1);
pref("media.eme.enabled", false);
pref("media.gmp-provider.enabled", false);
pref("media.gmp-manager.updateEnabled", false);
pref("media.gmp-gmpopenh264.enabled", false);
pref("media.gmp-widevinecdm.enabled", false);
pref("dom.webgpu.enabled", false);
pref("webgl.disabled", true);
pref("extensions.webcompat.enable_shims", false);
pref("extensions.webcompat.perform_injections", false);
pref("dom.push.enabled", false);
pref("dom.push.connection.enabled", false);
pref("dom.push.serverURL", "");
pref("network.connectivity-service.IPv4.url", "");
pref("network.connectivity-service.IPv6.url", "");
pref("network.trr.uri", "");
pref("geo.provider.network.url", "");
pref("browser.safebrowsing.malware.enabled", false);
pref("browser.safebrowsing.phishing.enabled", false);
pref("browser.safebrowsing.blockedURIs.enabled", false);
pref("browser.safebrowsing.downloads.enabled", false);
pref("browser.safebrowsing.downloads.remote.enabled", false);
pref("extensions.update.enabled", false);
pref("extensions.systemAddon.update.enabled", false);
pref("extensions.systemAddon.update.url", "");
pref("extensions.update.background.url", "");
pref("extensions.update.url", "");
pref("extensions.getAddons.get.url", "");
pref("extensions.getAddons.cache.enabled", false);
pref("stratacat.endpoints.remoteSettingsServer", "");
pref("stratacat.endpoints.remoteSettingsAttachments", "");
pref("stratacat.endpoints.geoNetworkUrl", "");
pref("stratacat.endpoints.pushServerUrl", "");
pref("stratacat.endpoints.captivePortalUrl", "");
pref("stratacat.endpoints.connectivityIpv4Url", "");
pref("stratacat.endpoints.connectivityIpv6Url", "");
pref("stratacat.endpoints.dohUri", "");
pref("stratacat.endpoints.addonUpdateUrl", "");
pref("stratacat.endpoints.addonGetUrl", "");
