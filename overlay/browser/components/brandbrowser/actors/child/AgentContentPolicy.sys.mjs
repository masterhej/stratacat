// Content-navigation policy for agent-leased browsing contexts.
// Depends only on pure/core protocol helpers; the actor shell re-exports the decision.

import {
  isAllowedSrcdocSubframe,
  isAllowedSystemErrorPage,
  isNavigationAllowed,
  isSubframeAllowed,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";

let contentPolicyRegistered = false;

const cp = Ci.nsIContentPolicy;
const mediaTypes = new Set([cp.TYPE_MEDIA, cp.TYPE_FONT, cp.TYPE_IMAGESET, cp.TYPE_IMAGE]);

export function agentContentLoadDecision(uri, info, sharedData = Services.cpmm.sharedData) {
  const type = info?.externalContentPolicyType;
  const isTopDoc = type === cp.TYPE_DOCUMENT;
  const isSubDoc = type === cp.TYPE_SUBDOCUMENT;
  const documentLoad = isTopDoc || isSubDoc;
  if (!info || (!documentLoad && !mediaTypes.has(type))) {
    return cp.ACCEPT;
  }
  const top = (info.targetBrowsingContext ?? info.frameBrowsingContext ?? info.browsingContext)?.top;
  if (!top?.agentJobOwnerId) {
    return cp.ACCEPT;
  }
  const lease = sharedData.get("BrandBrowser:AgentPolicies")?.get(top.agentJobOwnerId);
  if (documentLoad) {
    const now = Date.now();
    if (!lease || now >= lease.expiresAt) {
      return cp.REJECT_REQUEST;
    }
    const sharedOrigin = lease.sharedOrigins?.get?.(top.id);
    const policy = {
      navigateAllow: lease.origins ?? [],
      frameAllow: lease.frameAllow ?? [],
      allowKnownEmbeds: lease.allowKnownEmbeds !== false,
      extraOrigins: lease.extraOrigins ?? [],
      extraOriginsExpiresAt: lease.extraOriginsExpiresAt ?? null,
      sharedOrigins: sharedOrigin ? [sharedOrigin] : [],
    };
    if (isSubDoc) {
      const principal = info.triggeringPrincipal ?? info.loadingPrincipal;
      const userContextId = principal?.originAttributes?.userContextId;
      const allowed = isSubframeAllowed(uri?.spec, policy, now) ||
        (lease.userContextId > 0 && (userContextId == null || Number(userContextId) === lease.userContextId) &&
          isAllowedSrcdocSubframe(uri?.spec, policy, info, now));
      return allowed ? cp.ACCEPT : cp.REJECT_REQUEST;
    }
    const allowed = isNavigationAllowed(uri?.spec, policy, now) ||
      isAllowedSystemErrorPage(uri?.spec, policy, info, now);
    return allowed ? cp.ACCEPT : cp.REJECT_REQUEST;
  }
  return lease?.blockMediaBrowsers?.has(top.browserId ?? top.id) ? cp.REJECT_REQUEST : cp.ACCEPT;
}

export function registerContentPolicy() {
  if (contentPolicyRegistered || Services.appinfo.processType === Ci.nsIXULRuntime.PROCESS_TYPE_DEFAULT) {
    return;
  }
  const policy = {
    QueryInterface: ChromeUtils.generateQI(["nsIContentPolicy"]),
    shouldLoad(uri, info) {
      return agentContentLoadDecision(uri, info);
    },
    shouldProcess(uri, info) {
      return this.shouldLoad(uri, info);
    },
  };
  const contract = "@brandbrowser/agent-content-navigation-policy;1";
  Components.manager.QueryInterface(Ci.nsIComponentRegistrar).registerFactory(
    Components.ID("{392abdce-e857-4a26-b49b-d7c8fe4fd24f}"),
    "Brand Agent Content Navigation Policy", contract, { createInstance: iid => policy.QueryInterface(iid) }
  );
  Services.catMan.addCategoryEntry("content-policy", contract, contract, false, true);
  contentPolicyRegistered = true;
}
