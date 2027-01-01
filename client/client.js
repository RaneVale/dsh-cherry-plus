window.__ModuleLoader__.load({
  id: "dsh-cherry-plus",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require("react");
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const API_BASE = "dsh-cherry-plus/api";

    function apiUrl(path) {
      const suffix = String(path || "").replace(/^\/+/, "");
      const relative = suffix ? API_BASE + "/" + suffix : API_BASE;
      if (typeof document === "undefined" || !document.baseURI) return "/" + relative;
      try {
        return new URL(relative, document.baseURI).pathname;
      } catch (e) {
        return "/" + relative;
      }
    }

    async function api(path, method, body) {
      const init = {
        method: method || "GET",
        headers: { "x-dsh-cherry-plus": "1" },
        credentials: "same-origin",
      };
      if (body !== undefined) {
        init.headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const response = await fetch(apiUrl(path), init);
      let parsed = null;
      try { parsed = await response.json(); } catch (e) { parsed = null; }
      if (!response.ok) {
        const err = new Error((parsed && parsed.error) || "请求失败（HTTP " + response.status + "）");
        err.status = response.status;
        err.body = parsed;
        throw err;
      }
      return parsed;
    }

    function messageOf(error) {
      if (!error) return "未知错误";
      return error.message || String(error);
    }

    function formatTokens(value) {
      const n = Number(value);
      if (!isFinite(n) || n <= 0) return "";
      if (n >= 1000000) return (Math.round(n / 100000) / 10) + "M";
      if (n >= 1000) return Math.round(n / 1000) + "K";
      return String(n);
    }

    function formatTime(value) {
      if (!value) return "";
      try {
        return new Date(value).toLocaleString("zh-CN", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
      } catch (e) {
        return new Date(value).toLocaleString();
      }
    }

    function capabilityTags(model) {
      const caps = Array.isArray(model.capabilities) ? model.capabilities : [];
      const tags = [];
      if (caps.indexOf("function-call") !== -1) tags.push("工具调用");
      if (caps.indexOf("reasoning") !== -1) tags.push("推理");
      if (caps.indexOf("image-recognition") !== -1) tags.push("图像");
      const context = formatTokens(model.contextWindow);
      if (context) tags.push("上下文 " + context);
      return tags;
    }

    const S = {
      root: {
        display: "flex", flexDirection: "column", gap: "16px", maxWidth: "760px",
        color: "var(--dsw-alias-label-primary, inherit)", fontSize: "13px", lineHeight: 1.55, paddingBottom: "24px",
      },
      header: { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" },
      title: { margin: 0, fontSize: "18px", fontWeight: 600, letterSpacing: "0.01em" },
      subtitle: { margin: "4px 0 0", fontSize: "12px", color: "var(--dsw-alias-label-secondary, #6b7280)" },
      card: {
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))",
        borderRadius: "var(--dsw-radius-md, 12px)", padding: "16px",
        display: "flex", flexDirection: "column", gap: "12px", background: "transparent",
      },
      row: { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" },
      between: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" },
      stack: { display: "flex", flexDirection: "column", gap: "4px", minWidth: 0 },
      muted: { color: "var(--dsw-alias-label-secondary, #6b7280)", fontSize: "12px", margin: 0 },
      faint: { color: "var(--dsw-alias-label-tertiary, #9ca3af)", fontSize: "12px", margin: 0 },
      strong: { fontSize: "14px", fontWeight: 600 },
      avatar: {
        width: "36px", height: "36px", borderRadius: "50%", flex: "0 0 auto",
        display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 600, fontSize: "15px",
        background: "var(--dsw-alias-state-business-primary, #e2554f)", color: "var(--dsw-alias-label-primary-foreground, #fff)",
      },
      badgeOk: {
        display: "inline-flex", alignItems: "center", gap: "4px", padding: "1px 8px", borderRadius: "999px",
        fontSize: "11px", fontWeight: 500, border: "1px solid currentColor",
        color: "var(--dsw-alias-state-success-primary, #1f9d63)",
      },
      badgeInfo: {
        display: "inline-flex", alignItems: "center", gap: "4px", padding: "1px 8px", borderRadius: "999px",
        fontSize: "11px", fontWeight: 500, border: "1px solid currentColor",
        color: "var(--dsw-alias-state-business-primary, #e2554f)",
      },
      tag: {
        display: "inline-flex", alignItems: "center", padding: "1px 7px", borderRadius: "6px", fontSize: "11px",
        background: "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.14))",
        color: "var(--dsw-alias-label-secondary, #6b7280)", whiteSpace: "nowrap",
      },
      primaryBtn: {
        appearance: "none", border: "none", borderRadius: "8px", padding: "7px 16px", fontSize: "13px",
        fontWeight: 500, cursor: "pointer", whiteSpace: "nowrap",
        background: "var(--dsw-alias-state-business-primary, #e2554f)",
        color: "var(--dsw-alias-label-primary-foreground, #fff)",
      },
      ghostBtn: {
        appearance: "none", borderRadius: "8px", padding: "6px 12px", fontSize: "12px", cursor: "pointer",
        whiteSpace: "nowrap", background: "transparent",
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))",
        color: "var(--dsw-alias-label-primary, inherit)",
      },
      dangerBtn: {
        appearance: "none", borderRadius: "8px", padding: "6px 12px", fontSize: "12px", cursor: "pointer",
        whiteSpace: "nowrap", background: "transparent",
        border: "1px solid var(--dsw-alias-state-error-primary, #d14343)",
        color: "var(--dsw-alias-state-error-primary, #d14343)",
      },
      error: {
        border: "1px solid var(--dsw-alias-state-error-primary, #d14343)",
        color: "var(--dsw-alias-state-error-primary, #d14343)",
        borderRadius: "10px", padding: "10px 12px", fontSize: "12px", wordBreak: "break-word",
        background: "transparent",
      },
      notice: {
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))",
        borderRadius: "10px", padding: "12px", fontSize: "12px",
        display: "flex", flexDirection: "column", gap: "8px",
        background: "var(--dsw-alias-bg-layer-1, transparent)",
      },
      link: {
        wordBreak: "break-all", fontSize: "12px", cursor: "pointer", textDecoration: "underline",
        color: "var(--dsw-alias-state-business-primary, #2563eb)",
      },
      input: {
        flex: "1 1 260px", minWidth: "220px", boxSizing: "border-box",
        borderRadius: "8px", padding: "6px 10px", fontSize: "12px",
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))",
        background: "transparent", color: "var(--dsw-alias-label-primary, inherit)",
      },
      barRow: { display: "flex", alignItems: "center", gap: "10px", fontSize: "12px" },
      barTrack: {
        height: "6px", borderRadius: "999px", flex: 1, minWidth: "100px", overflow: "hidden",
        background: "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.18))",
      },
      barLabel: { minWidth: "92px", textAlign: "right", whiteSpace: "nowrap", color: "var(--dsw-alias-label-secondary, #6b7280)" },
      modelList: {
        display: "flex", flexDirection: "column", maxHeight: "320px", overflowY: "auto",
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2))", borderRadius: "10px",
      },
      modelRow: {
        display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px",
        padding: "8px 12px", borderBottom: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.14))",
      },
      modelName: { fontSize: "13px", fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
      mono: { fontSize: "11px", fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", wordBreak: "break-all" },
    };

    function CherryIcon(props) {
      const size = (props && props.size) || 16;
      return h("svg", { width: size, height: size, viewBox: "0 0 24 24", "aria-hidden": "true", focusable: "false" },
        h("path", { d: "M12.2 9.2c.5-3.1 2.5-5.4 5.2-6.3", fill: "none", stroke: "#3fa36b", strokeWidth: "1.8", strokeLinecap: "round" }),
        h("circle", { cx: "8.6", cy: "15", r: "5.2", fill: "#e2554f" }),
        h("circle", { cx: "16.2", cy: "13.4", r: "5", fill: "#f0786f" })
      );
    }

    function ErrorBanner(props) {
      if (!props.text) return null;
      return h("div", { style: S.error, role: "alert" }, props.text);
    }

    function QuotaBlock(props) {
      const catalog = props.catalog;
      const nameById = {};
      for (const model of catalog.models) nameById[model.id] = model.name;
      const pools = Array.isArray(catalog.quota) ? catalog.quota : [];
      if (pools.length === 0) {
        return h("p", { style: S.muted }, "当前账号没有返回额度窗口信息。");
      }
      return h("div", { style: { display: "flex", flexDirection: "column", gap: "10px" } },
        pools.map((pool, index) => {
          const names = pool.models.map((id) => nameById[id] || id);
          const label = names.length > 0
            ? (names.slice(0, 2).join("、") + (names.length > 2 ? " 等 " + names.length + " 个模型" : ""))
            : "额度池 " + (index + 1);
          return h("div", { key: index, style: { display: "flex", flexDirection: "column", gap: "6px" } },
            h("div", { style: S.muted }, label),
            pool.windows.map((win, winIndex) => {
              const pct = win.limitUnits > 0 ? Math.round((win.usedUnits / win.limitUnits) * 100) : 0;
              const danger = win.limitUnits > 0 && win.usedUnits >= win.limitUnits;
              return h("div", { key: winIndex, style: S.barRow },
                h("div", { style: S.barTrack },
                  h("div", { style: { height: "100%", width: Math.min(100, Math.max(0, pct)) + "%", borderRadius: "999px", background: danger ? "var(--dsw-alias-state-error-primary, #d14343)" : "var(--dsw-alias-state-business-primary, #e2554f)" } })
                ),
                h("div", { style: S.barLabel }, win.usedUnits + " / " + win.limitUnits + "（" + pct + "%）")
              );
            })
          );
        })
      );
    }

    function ModelList(props) {
      const models = props.models;
      if (models.length === 0) {
        return h("p", { style: S.muted }, "当前账号没有可用模型。如果已订阅 Cherry Plus，请点击「刷新数据」重试。");
      }
      return h("div", { style: S.modelList },
        models.map((model) => {
          const tags = capabilityTags(model);
          return h("div", { key: model.id, style: S.modelRow },
            h("div", { style: S.stack },
              h("div", { style: S.modelName, title: model.name }, model.name),
              h("div", { style: Object.assign({}, S.faint, S.mono), title: model.id }, model.id)
            ),
            h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", justifyContent: "flex-end" } },
              tags.map((tag) => h("span", { key: tag, style: S.tag }, tag))
            )
          );
        })
      );
    }

    function CherryPlusPanel() {
      const [snap, setSnap] = useState(null);
      const [error, setError] = useState(null);
      const [busy, setBusy] = useState("");
      const [copied, setCopied] = useState(false);
      const [loading, setLoading] = useState(true);
      const [callbackInput, setCallbackInput] = useState("");
      const [completeError, setCompleteError] = useState(null);
      const [completing, setCompleting] = useState(false);
      const catalogRequested = useRef(false);

      const load = useCallback(async () => {
        try {
          const next = await api("status");
          setSnap(next);
          return next;
        } catch (e) {
          setError(messageOf(e));
          return null;
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => { load(); }, [load]);

      const pending = !!(snap && snap.login && snap.login.phase === "pending");

      useEffect(() => {
        if (!pending) return undefined;
        const timer = setInterval(() => { load(); }, 1500);
        return () => clearInterval(timer);
      }, [pending, load]);

      const signedIn = !!(snap && snap.signedIn);
      const hasCatalog = !!(snap && snap.catalog);

      useEffect(() => {
        if (signedIn && !hasCatalog && !catalogRequested.current) {
          catalogRequested.current = true;
          api("refresh", "POST")
            .then((next) => { if (next) setSnap(next); })
            .catch((e) => {
              if (e && e.body && e.body.status) setSnap(e.body.status);
              setError(messageOf(e));
            })
            .finally(() => { setTimeout(() => { catalogRequested.current = false; }, 4000); });
        }
        if (!signedIn) catalogRequested.current = false;
      }, [signedIn, hasCatalog]);

      const startLogin = async () => {
        setError(null);
        setCompleteError(null);
        setCallbackInput("");
        setBusy("login");
        let popup = null;
        try { popup = window.open("about:blank", "_blank"); } catch (e) { popup = null; }
        try {
          const result = await api("login", "POST");
          if (result && result.url) {
            let opened = false;
            if (popup && !popup.closed) {
              try { popup.opener = null; popup.location.href = result.url; opened = true; } catch (e) { opened = false; }
            }
            if (!opened) {
              try { window.open(result.url, "_blank", "noopener,noreferrer"); } catch (e) { /* link fallback is shown in the panel */ }
            }
          }
          await load();
        } catch (e) {
          try { if (popup && !popup.closed) popup.close(); } catch (err) { /* ignore */ }
          setError(messageOf(e));
          await load();
        } finally {
          setBusy("");
        }
      };

      const cancelLogin = async () => {
        setBusy("cancel");
        setError(null);
        setCompleteError(null);
        try { setSnap(await api("login/cancel", "POST")); }
        catch (e) { setError(messageOf(e)); await load(); }
        finally { setBusy(""); }
      };

      const completeFromLink = async () => {
        const value = callbackInput.trim();
        if (!value) {
          setCompleteError("请先粘贴浏览器地址栏中的完整链接");
          return;
        }
        setCompleting(true);
        setCompleteError(null);
        setError(null);
        try {
          const next = await api("login/complete", "POST", { callbackUrl: value });
          setSnap(next);
          setCallbackInput("");
        } catch (e) {
          if (e && e.body && e.body.status) setSnap(e.body.status);
          setCompleteError(messageOf(e));
        } finally {
          setCompleting(false);
        }
      };

      const refreshData = async () => {
        setBusy("refresh");
        setError(null);
        try { setSnap(await api("refresh", "POST")); }
        catch (e) {
          if (e && e.body && e.body.status) setSnap(e.body.status);
          setError(messageOf(e));
        } finally { setBusy(""); }
      };

      const logout = async () => {
        setBusy("logout");
        setError(null);
        try { setSnap(await api("logout", "POST")); }
        catch (e) { setError(messageOf(e)); await load(); }
        finally { setBusy(""); }
      };

      const copyLink = () => {
        const url = snap && snap.login && snap.login.url;
        if (!url) return;
        try {
          Promise.resolve(navigator.clipboard.writeText(url)).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
          }).catch(() => {});
        } catch (e) { /* clipboard unavailable */ }
      };

      const header = h("div", { style: S.header },
        h("div", { style: S.stack },
          h("h2", { style: S.title }, "Cherry Plus"),
          h("p", { style: S.subtitle }, "在 DeepSeek Harness 中登录 Cherry Plus 订阅账号，并使用 Cherry Cloud 提供的模型。")
        ),
        snap && snap.signedIn ? h("span", { style: S.badgeOk }, "已登录") : null
      );

      if (!snap) {
        return h("div", { style: S.root }, header,
          loading
            ? h("div", { style: S.card }, h("p", { style: S.muted }, "正在读取 Cherry Plus 状态…"))
            : h(ErrorBanner, { text: error || "无法读取 Cherry Plus 状态，请刷新重试。" })
        );
      }

      const loginPhase = (snap.login && snap.login.phase) || "idle";
      const loginUrl = (snap.login && snap.login.url) || null;
      const loginError = loginPhase === "error" ? snap.login.error : null;
      const catalog = snap.catalog;
      const models = catalog ? catalog.models : [];
      const plans = catalog ? catalog.plans : [];

      const sections = [];

      if (!snap.signedIn) {
        const waiting = loginPhase === "pending" && loginUrl;
        sections.push(h("div", { key: "signin", style: S.card },
          h("div", { style: S.stack },
            h("div", { style: S.strong }, waiting ? "等待浏览器完成登录…" : "登录 Cherry Plus"),
            h("p", { style: S.muted },
              waiting
                ? "请在浏览器标签页中完成 Cherry Plus 账号登录。登录成功后本页会自动更新；如果浏览器没有回到本页，请使用下方的手动完成方式。"
                : "登录将在浏览器中打开 Cherry Plus 官方账号页面；授权完成后会自动回到这里。"
            )
          ),
          waiting
            ? h("div", { style: S.notice },
                h("div", { style: S.row },
                  h("a", { href: loginUrl, target: "_blank", rel: "noopener noreferrer", style: S.link }, "如果登录页面没有自动打开，点击这里打开登录页面"),
                  h("button", { type: "button", style: S.ghostBtn, onClick: copyLink }, copied ? "已复制链接" : "复制链接")
                ),
                h("p", { style: S.faint }, "登录流程约 10 分钟内有效。"),
                h("div", { style: { display: "flex", flexDirection: "column", gap: "6px", borderTop: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.2))", paddingTop: "10px" } },
                  h("div", { style: S.strong }, "登录后没有自动回到这里？"),
                  h("p", { style: S.faint }, "如果 DSH 运行在 NAS、Docker 镜像或远程服务器上，浏览器登录后会跳转到打不开的 127.0.0.1 地址，这是正常现象。请复制浏览器地址栏中的完整链接（以 http://127.0.0.1:端口/cloud-auth/callback 开头），粘贴到下面完成登录。"),
                  h("div", { style: S.row },
                    h("input", {
                      type: "url",
                      style: S.input,
                      value: callbackInput,
                      spellCheck: false,
                      autoComplete: "off",
                      placeholder: "http://127.0.0.1:端口/cloud-auth/callback?code=...&state=...",
                      onChange: (event) => {
                        setCallbackInput(event.target.value);
                        if (completeError) setCompleteError(null);
                      },
                      onKeyDown: (event) => {
                        if (event.key === "Enter" && !completing) {
                          event.preventDefault();
                          completeFromLink();
                        }
                      },
                    }),
                    h("button", { type: "button", style: S.primaryBtn, disabled: completing, onClick: completeFromLink }, completing ? "正在完成…" : "完成登录")
                  ),
                  completeError
                    ? h("p", { style: Object.assign({}, S.muted, { color: "var(--dsw-alias-state-error-primary, #d14343)" }) }, completeError)
                    : null
                )
              )
            : null,
          h("div", { style: S.row },
            waiting
              ? h("button", { type: "button", style: S.ghostBtn, disabled: busy === "cancel", onClick: cancelLogin }, busy === "cancel" ? "正在取消…" : "取消登录")
              : h("button", { type: "button", style: S.primaryBtn, disabled: busy === "login", onClick: startLogin }, busy === "login" ? "正在准备登录…" : "登录 Cherry Plus"),
            !waiting ? h("span", { style: S.faint }, "登录凭据仅保存在本机 DSH 数据目录") : null
          ),
          loginError ? h("p", { style: Object.assign({}, S.muted, { color: "var(--dsw-alias-state-error-primary, #d14343)" }) }, loginError) : null
        ));
      } else {
        const displayName = (snap.account && snap.account.displayName) || "Cherry Plus 账号";
        const initial = displayName.trim().slice(0, 1).toUpperCase() || "C";
        const sessionExpires = (snap.account && snap.account.sessionExpiresAt) || (catalog && catalog.accountExpiresAt);
        sections.push(h("div", { key: "account", style: S.card },
          h("div", { style: S.between },
            h("div", { style: { display: "flex", alignItems: "center", gap: "12px", minWidth: 0 } },
              h("div", { style: S.avatar, "aria-hidden": "true" }, initial),
              h("div", { style: S.stack },
                h("div", { style: S.strong }, displayName),
                h("p", { style: S.muted }, plans.length > 0
                  ? plans.map((plan) => plan.name + (plan.isFree ? "（免费）" : "")).join(" · ")
                  : "正在读取套餐信息…")
              )
            ),
            h("div", { style: S.row },
              h("button", { type: "button", style: S.ghostBtn, disabled: busy === "refresh", onClick: refreshData }, busy === "refresh" ? "正在刷新…" : "刷新数据"),
              h("button", { type: "button", style: S.dangerBtn, disabled: busy === "logout", onClick: logout }, busy === "logout" ? "正在退出…" : "退出登录")
            )
          ),
          plans.length > 0
            ? h("div", { style: S.row },
                plans.map((plan, index) => h("span", { key: (plan.id || plan.name) + index, style: S.badgeInfo },
                  plan.name + (plan.isFree ? " · 免费" : " · 订阅") + (plan.modelCount > 0 ? " · " + plan.modelCount + " 个模型" : "")
                ))
              )
            : null,
          sessionExpires
            ? h("p", { style: S.faint }, "当前会话有效期至 " + formatTime(sessionExpires))
            : null,
          catalog ? h("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } },
            h("div", { style: S.muted }, "套餐用量"),
            h(QuotaBlock, { catalog: catalog })
          ) : h("p", { style: S.muted }, "正在加载套餐与模型目录…")
        ));

        sections.push(h("div", { key: "models", style: S.card },
          h("div", { style: S.between },
            h("div", { style: { display: "flex", alignItems: "center", gap: "8px" } },
              h("div", { style: S.strong }, "可用模型"),
              h("span", { style: S.tag }, models.length + " 个")
            ),
            catalog && catalog.fetchedAt ? h("span", { style: S.faint }, "更新于 " + formatTime(catalog.fetchedAt)) : null
          ),
          h(ModelList, { models: models }),
          h("p", { style: S.faint }, "在会话的模型选择器中选择提供方「Cherry Plus」下的模型即可使用。")
        ));
      }

      return h("div", { style: S.root },
        header,
        h(ErrorBanner, { text: error }),
        sections,
        h("p", { style: S.faint }, "登录凭据仅保存在本机 DSH 数据目录（~/.dsh/cherry-plus）；模型请求直接发往 Cherry Cloud 官方接口。")
      );
    }

    const name = "cherry-plus";
    const inject = ["slots"];

    function apply(ctx) {
      ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section",
        id: "cherry-plus",
        order: 45,
        label: () => "Cherry Plus",
      }, CherryPlusPanel));
      ctx.slots.inject("settings.section.icon", () => ctx.slots.register({
        name: "settings.section.icon",
        id: "cherry-plus",
      }, (owner) => h(CherryIcon, { size: (owner && owner.size) || 16 })));
    }

    exports.name = name;
    exports.inject = inject;
    exports.apply = apply;
    exports.__apiUrl = apiUrl;
    return module.exports;
  },
});
