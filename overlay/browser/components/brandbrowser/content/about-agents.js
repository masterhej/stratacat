const { BrandAgentManager } = ChromeUtils.importESModule(
  "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs",
);
const { BrandCatalog } = ChromeUtils.importESModule(
  "resource:///modules/brandbrowser/BrandCatalog.sys.mjs",
);

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text) {
    node.textContent = text;
  }
  return node;
}

function formatAge(ms) {
  if (!ms) {
    return "";
  }
  const diffS = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diffS < 60) {
    return `${diffS}s ago`;
  }
  const mins = Math.floor(diffS / 60);
  if (mins < 60) {
    return `${mins}m ago`;
  }
  return `${Math.floor(mins / 60)}h ${mins % 60}m ago`;
}

function renderOverview() {
  const handoffsEl = document.getElementById("handoffs-list");
  const sessionsEl = document.getElementById("sessions-list");
  if (!handoffsEl || !sessionsEl) {
    return;
  }
  const { sessions, handoffs } = BrandAgentManager.getLiveOverview();

  handoffsEl.replaceChildren();
  if (!handoffs.length) {
    handoffsEl.append(el("p", "empty", "No pending human handoffs."));
  } else {
    for (const h of handoffs) {
      const card = el("article", "card");
      const header = el("div", "card-header");
      const titleBox = el("div");
      titleBox.append(
        el("div", "card-title", `${h.brand_name} (${h.client_name || "agent"})`),
        el("div", "card-meta", `Reason: ${h.reason}${h.message ? " | " + h.message : ""} | Requested ${formatAge(h.requested_at)}`),
      );
      header.append(titleBox, el("span", "pill is-pending", h.status));
      card.append(header);

      const actions = el("div", "actions");
      const returnBtn = el("button", "btn btn-primary", "Return to Bot");
      returnBtn.type = "button";
      returnBtn.addEventListener("click", () => {
        BrandAgentManager.returnBrandAgentHandoff(h.handoff_id, h.tab_id, "returned");
        renderOverview();
      });
      const cancelBtn = el("button", "btn", "Cancel Handoff");
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", () => {
        BrandAgentManager.returnBrandAgentHandoff(h.handoff_id, h.tab_id, "cancelled");
        renderOverview();
      });
      const stopBtn = el("button", "btn btn-danger", "End Session");
      stopBtn.type = "button";
      stopBtn.addEventListener("click", async () => {
        await BrandAgentManager.stopSessionById(h.session_id, "operator-stop");
        renderOverview();
      });
      actions.append(returnBtn, cancelBtn, stopBtn);
      card.append(actions);
      handoffsEl.append(card);
    }
  }

  sessionsEl.replaceChildren();
  if (!sessions.length) {
    sessionsEl.append(el("p", "empty", "No active AI agent sessions."));
  } else {
    for (const s of sessions) {
      const card = el("article", "card");
      const header = el("div", "card-header");
      const holderLabel = s.holder?.client_name || s.holder?.client_id || "Unnamed client";
      const purposePart = s.holder?.purpose ? ` | Purpose: ${s.holder.purpose}` : "";
      const titleBox = el("div");
      titleBox.append(
        el("div", "card-title", `${s.brand_name}: ${holderLabel}`),
        el("div", "card-meta", `Session ${s.session_id}${purposePart} | Last activity ${formatAge(s.last_activity_at)}`),
      );
      header.append(titleBox, el("span", `pill is-${s.status}`, s.status));
      card.append(header);

      if (s.tabs.length) {
        const tabsBox = el("div", "tabs-list");
        for (const tab of s.tabs) {
          const row = el("div", "tab-row");
          const challengeTag = tab.challenge ? ` [${tab.challenge.type}]` : "";
          row.append(
            el("span", "", `${tab.tab_id} (${tab.state}${challengeTag})`),
            el("span", "tab-url", tab.url || "about:blank"),
          );
          tabsBox.append(row);
        }
        card.append(tabsBox);
      }

      const actions = el("div", "actions");
      if (s.status === "handoff" && s.handoff?.handoff_id) {
        const retBtn = el("button", "btn btn-primary", "Return to Bot");
        retBtn.type = "button";
        retBtn.addEventListener("click", () => {
          BrandAgentManager.returnBrandAgentHandoff(s.handoff.handoff_id, s.handoff.tab_id, "returned");
          renderOverview();
        });
        actions.append(retBtn);
      }
      const toggleBtn = el("button", "btn", s.paused ? "Resume" : "Pause");
      toggleBtn.type = "button";
      toggleBtn.addEventListener("click", () => {
        if (s.paused) {
          BrandAgentManager.resumeSessionById(s.session_id);
        } else {
          BrandAgentManager.pauseSessionById(s.session_id, "operator-pause");
        }
        renderOverview();
      });
      const endBtn = el("button", "btn btn-danger", "End Session");
      endBtn.type = "button";
      endBtn.addEventListener("click", async () => {
        await BrandAgentManager.stopSessionById(s.session_id, "operator-stop");
        renderOverview();
      });
      actions.append(toggleBtn, endBtn);
      card.append(actions);
      sessionsEl.append(card);
    }
  }
}

document.getElementById("refresh-btn")?.addEventListener("click", renderOverview);
const unsubscribe = BrandCatalog.subscribe(topic => {
  if (topic === "status" || topic === "brands") {
    renderOverview();
  }
});
window.addEventListener("unload", () => {
  unsubscribe?.();
});
renderOverview();
