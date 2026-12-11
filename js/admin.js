import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";

const firebaseConfig = {
  apiKey: "AIzaSyCiLKZ60vouMQ1nH-SWm4Xo9XsIPUjrFIY",
  authDomain: "awa-site-5b7d3.firebaseapp.com",
  projectId: "awa-site-5b7d3",
  storageBucket: "awa-site-5b7d3.firebasestorage.app",
  messagingSenderId: "332521039487",
  appId: "1:332521039487:web:a5bddfbeadf3ca4533014a"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);

const STORAGE_KEY_PREFIX = "awa_admin_draft_v1_";
const AI_BUDGET_STORAGE_KEY = "awa_admin_ai_budget_usd";
const GH_TOKEN_STORAGE_KEY = "awa_admin_gh_token";
const GH_REPO = "vitorgoncalvesilva-collab/awa-site";
const PUBLISH_WORKFLOW_FILE = "publish-draft.yml";
const DRIVE_FOLDERS = {
  root: "1bFR5bJFodhvSFRxKiAz4YvOthmp-Oz71",
  inbox: "1AiAVYhlr-PGMSvJSA9-Kgx36GgQPASFa",
  done: "1tWlUIgzXVQlwZhU-jRLsM8WrZ60f9siW",
  assets: "1nU7vVM1fh_k19jxIqJ7xzVlqtpaGV5PT"
};

const loginView = document.getElementById("admin-login-view");
const appView = document.getElementById("admin-app-view");
const loginForm = document.getElementById("admin-login-form");
const emailInput = document.getElementById("admin-email");
const passwordInput = document.getElementById("admin-password");
const loginError = document.getElementById("admin-login-error");
const loginSubmit = document.getElementById("admin-login-submit");
const userEmailEl = document.getElementById("admin-user-email");
const logoutBtn = document.getElementById("admin-logout-btn");
const toastEl = document.getElementById("admin-toast");

let panelInitialized = false;
let toastTimer = null;
let loadedDrafts = [];
let activeDraftState = null;
let takeAutoplayObserver = null;
let takeAutoplayCleanup = null;

function showToast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.classList.add("is-visible");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("is-visible"), 2600);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatAuthError(err) {
  const code = (err && err.code) || "";
  if (
    code === "auth/invalid-credential" ||
    code === "auth/wrong-password" ||
    code === "auth/user-not-found" ||
    code === "auth/invalid-email"
  ) {
    return "E-mail ou senha incorretos. Verifique e tente novamente.";
  }
  if (code === "auth/operation-not-allowed") {
    return "Ative o método E-mail/senha no Firebase Console.";
  }
  if (code === "auth/unauthorized-domain") {
    return "Domínio não autorizado no Firebase Auth.";
  }
  if (code === "auth/too-many-requests") {
    return "Muitas tentativas seguidas. Aguarde alguns instantes.";
  }
  if (code === "auth/network-request-failed") {
    return "Erro de conexão. Verifique sua internet.";
  }
  return `Não foi possível entrar (${code || "erro inesperado"}).`;
}

if (loginForm) {
  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    loginError.hidden = true;
    loginSubmit.disabled = true;
    loginSubmit.textContent = "Entrando...";
    try {
      await signInWithEmailAndPassword(auth, emailInput.value.trim(), passwordInput.value);
      passwordInput.value = "";
    } catch (err) {
      console.error("[ÀWA Admin Auth]", err);
      loginError.textContent = formatAuthError(err);
      loginError.hidden = false;
      passwordInput.focus();
    } finally {
      loginSubmit.disabled = false;
      loginSubmit.textContent = "Entrar no Portal";
    }
  });
}

if (logoutBtn) {
  logoutBtn.addEventListener("click", async () => {
    await signOut(auth);
  });
}

onAuthStateChanged(auth, (user) => {
  if (user) {
    loginView.hidden = true;
    appView.hidden = false;
    userEmailEl.textContent = user.email || "";
    if (!panelInitialized) {
      panelInitialized = true;
      initAdminPanel();
    }
  } else {
    appView.hidden = true;
    loginView.hidden = false;
    userEmailEl.textContent = "";
  }
});

// =========================================================================
// PAINEL PRINCIPAL
// =========================================================================
function initAdminPanel() {
  bindTabs();
  loadDraftsQueue();
  renderPublishedProjects();
  loadAiUsage();

  const reloadBtn = document.getElementById("btn-reload-drafts");
  if (reloadBtn) reloadBtn.addEventListener("click", loadDraftsQueue);

  const demoBtn = document.getElementById("btn-demo-guide");
  if (demoBtn) demoBtn.addEventListener("click", openDemoGuide);

  initGitHubTokenButton();

  const aiPill = document.getElementById("admin-ai-pill");
  if (aiPill) {
    aiPill.addEventListener("click", () => {
      activateTab("pipeline");
      const card = document.getElementById("ai-coin-counter-card");
      if (card) setTimeout(() => card.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
    });
  }

  const projSearch = document.getElementById("admin-proj-search");
  const projVis = document.getElementById("admin-proj-visibility");
  if (projSearch) projSearch.addEventListener("input", renderPublishedProjects);
  if (projVis) projVis.addEventListener("change", renderPublishedProjects);
}

function bindTabs() {
  const tabs = document.querySelectorAll("[data-admin-tab]");
  const panels = {
    drafts: document.getElementById("tab-panel-drafts"),
    projects: document.getElementById("tab-panel-projects"),
    pipeline: document.getElementById("tab-panel-pipeline")
  };

  tabs.forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.adminTab;
      tabs.forEach((t) => t.classList.toggle("active", t === btn));
      Object.entries(panels).forEach(([key, el]) => {
        if (el) el.hidden = key !== target;
      });
    });
  });
}

function activateTab(tabName) {
  const btn = document.querySelector(`[data-admin-tab="${tabName}"]`);
  if (btn) btn.click();
}

// =========================================================================
// FILA DE RASCUNHOS DO DRIVE (admin/drafts/index.json)
// =========================================================================
async function loadDraftsQueue() {
  const queueEl = document.getElementById("drafts-queue-grid");
  if (!queueEl) return;

  try {
    const res = await fetch(`admin/drafts/index.json?ts=${Date.now()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    loadedDrafts = Array.isArray(payload.drafts) ? payload.drafts : [];
  } catch (_) {
    loadedDrafts = [];
  }

  renderDraftsQueue();
}

function renderDraftsQueue() {
  const queueEl = document.getElementById("drafts-queue-grid");
  if (!queueEl) return;

  if (!loadedDrafts.length) {
    queueEl.innerHTML = `
      <div class="admin-empty-box">
        <div>
          <div class="eyebrow" style="margin-bottom:6px;">Fila vazia</div>
          <p style="color:var(--fg-muted);font-size:0.9rem;max-width:62ch;">
            Nenhum projeto novo em <code>00_inbox_processar</code> sincronizado ainda. Use <strong>Abrir Guide de Demonstração</strong> ou edite qualquer obra em <strong>Projetos Publicados</strong>.
          </p>
        </div>
      </div>`;
    return;
  }

  queueEl.innerHTML = loadedDrafts
    .map((d) => {
      const isCurrent = activeDraftState && activeDraftState.id === d.id;
      const takesCount = Array.isArray(d.takes) ? d.takes.length : 0;
      return `
        <article class="admin-draft-card ${isCurrent ? "is-active" : ""}" data-draft-card="${escapeHtml(d.id)}">
          <div class="news-meta-row">
            <span class="news-tag">${escapeHtml(d.status || "RASCUNHO")}</span>
            <span>${takesCount} takes</span>
          </div>
          <h3 style="font-family:var(--font-display);font-size:1.1rem;font-weight:500;">${escapeHtml(d.title || d.id)}</h3>
          <p class="admin-draft-folder" style="font-size:0.82rem;color:var(--fg-muted);">${escapeHtml(d.driveFolder || "00_inbox_processar")}</p>
          <button type="button" class="btn btn-primary btn-sm" data-open-draft="${escapeHtml(d.id)}" style="margin-top:auto;">
            Abrir Guide
          </button>
        </article>`;
    })
    .join("");

  queueEl.querySelectorAll("[data-draft-card]").forEach((card) => {
    card.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      const found = loadedDrafts.find((d) => d.id === card.dataset.draftCard);
      if (found) openGuideForDraft(found);
    });
  });

  queueEl.querySelectorAll("[data-open-draft]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const found = loadedDrafts.find((d) => d.id === btn.dataset.openDraft);
      if (found) openGuideForDraft(found);
    });
  });
}

function openDemoGuide() {
  const projects = window.AWA_PROJECTS || [];
  const shots = window.AWA_SHOTS || [];
  const sampleProj =
    projects.find((p) => p.id === "irmas-de-sangue") ||
    projects.find((p) => shots.some((s) => s.projectId === p.id)) ||
    projects[0];

  if (!sampleProj) {
    showToast("Nenhum projeto disponível para demonstração.");
    return;
  }

  const sampleTakes = shots
    .filter((s) => s.projectId === sampleProj.id)
    .slice(0, 12)
    .map((s, idx) => ({
      id: s.id,
      index: idx + 1,
      title: s.title,
      timecode: s.timecode,
      image: s.image,
      video: s.video,
      aspect: s.aspect || "16 / 9"
    }));

  openGuideForDraft(buildDraftFromProject(sampleProj, sampleTakes, { isDemo: true }));
}

function buildDraftFromProject(project, takes, { isDemo = false } = {}) {
  const poolKeys = Object.keys(window.AWA_MAKING_OF_POOLS || {});
  const makingOfList = [];
  if (typeof project.makingOf === "string") {
    makingOfList.push({ url: project.makingOf, orientation: "" });
  } else if (Array.isArray(project.makingOf)) {
    project.makingOf.forEach((m) => {
      if (typeof m === "string") makingOfList.push({ url: m, orientation: "" });
      else if (m && m.url) makingOfList.push({ url: m.url, orientation: m.orientation || "" });
    });
  } else if (project.makingOf && project.makingOf.url) {
    makingOfList.push({ url: project.makingOf.url, orientation: project.makingOf.orientation || "" });
  } else if (project.makingOf && Array.isArray(project.makingOf.items)) {
    project.makingOf.items.forEach((m) => {
      if (m && m.url) makingOfList.push({ url: m.url, orientation: m.orientation || "" });
    });
  }

  const cats = Array.isArray(project.categories) && project.categories.length
    ? project.categories
    : project.category
      ? [project.category]
      : ["Publicidade"];

  return {
    id: project.id,
    sourceMode: isDemo ? "demo" : "published",
    title: project.title || "",
    category: cats[0] || "Publicidade",
    categories: [...cats],
    year: project.year || String(new Date().getFullYear()),
    client: project.client || "",
    aspectRatio: project.aspectRatio || "16:9 (1920×1080)",
    camera: project.camera || "",
    lenses: project.lenses || "",
    status: project.status || "",
    hidden: Boolean(project.hidden),
    logline: project.logline || "",
    synopsis: project.synopsis || "",
    directorNote: project.directorNote || "",
    youtubeUrl: project.youtubeUrl || "",
    liveUrl: project.liveUrl || `https://vitorgoncalvesilva-collab.github.io/awa-site/projeto.html?id=${project.id}`,
    makingOfPool: project.makingOfPool && poolKeys.includes(project.makingOfPool) ? project.makingOfPool : "",
    makingOfUrls: makingOfList.map((m) => m.url).join("\n"),
    makingOfOrientation: (makingOfList[0] && makingOfList[0].orientation) || "auto",
    credits: Array.isArray(project.credits) ? project.credits.map((c) => ({ ...c })) : [],
    takes: takes || [],
    selectedIds: [],
    groups: []
  };
}

// =========================================================================
// GUIDE VISUAL CLICÁVEL + EDITOR DE FICHA TÉCNICA
// =========================================================================
function loadSavedState(draft) {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PREFIX + draft.id);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function openGuideForDraft(rawDraft) {
  const saved = loadSavedState(rawDraft);
  const merged = { ...rawDraft };
  if (saved) {
    Object.keys(saved).forEach((k) => {
      if (k === "takes") return;
      const v = saved[k];
      if (Array.isArray(v)) {
        if (v.length > 0) merged[k] = v;
      } else if (typeof v === "string") {
        if (v.trim() !== "") merged[k] = v;
      } else if (v !== undefined && v !== null) {
        merged[k] = v;
      }
    });
    merged.takes = rawDraft.takes || saved.takes || [];
  }

  activeDraftState = {
    ...merged,
    selectedSet: new Set(Array.isArray(merged.selectedIds) ? merged.selectedIds : []),
    groups: Array.isArray(merged.groups) ? merged.groups : [],
    groupMode: false,
    pendingGroupIds: new Set(),
    autoplayEnabled: activeDraftState?.autoplayEnabled ?? true
  };

  renderDraftsQueue();
  renderGuideWorkspace();
  activateTab("drafts");

  const root = document.getElementById("guide-workspace-root");
  if (root) {
    setTimeout(() => root.scrollIntoView({ behavior: "smooth", block: "start" }), 100);
  }
}

function getGroupForTake(takeId) {
  if (!activeDraftState) return null;
  return activeDraftState.groups.find((g) => g.takeIds.includes(takeId)) || null;
}

function renderGuideWorkspace() {
  const root = document.getElementById("guide-workspace-root");
  if (!root || !activeDraftState) return;

  const d = activeDraftState;
  const poolKeys = Object.keys(window.AWA_MAKING_OF_POOLS || {});
  const categories = ["Publicidade", "Ficção", "Documentário", "Videoclipe", "Show Ao Vivo", "Bastidores"];

  root.innerHTML = `
    <div class="admin-guide-layout">
      <!-- COLUNA ESQUERDA: GUIDE VISUAL DE TAKES -->
      <div>
        <div class="guide-toolbar">
          <div class="guide-toolbar-stats" id="guide-stats-text"></div>
          <div class="guide-toolbar-actions">
            <button type="button" class="guide-autoplay-btn ${d.autoplayEnabled ? "is-on" : ""}" id="guide-autoplay-toggle" title="Tocar vídeos visíveis automaticamente sem precisar passar o mouse">
              <span class="guide-autoplay-dot"></span>
              <span>Autoplay: ${d.autoplayEnabled ? "ON" : "OFF"}</span>
            </button>
            <button type="button" class="btn btn-ghost btn-sm" id="guide-select-all">Selecionar Todos</button>
            <button type="button" class="btn btn-ghost btn-sm" id="guide-clear-all">Limpar</button>
            <button type="button" class="btn ${d.groupMode ? "btn-primary" : "btn-ghost"} btn-sm" id="guide-toggle-group-mode">
              ${
                d.groupMode
                  ? `Agrupando (${d.pendingGroupIds.size})`
                  : d.pendingGroupIds.size > 0
                    ? `Agrupar Seq. (${d.pendingGroupIds.size})`
                    : "Modo Agrupar Sequência"
              }
            </button>
            <button type="button" class="btn btn-sm guide-btn-create-seq" id="guide-commit-group" ${d.groupMode ? "" : "hidden"} ${d.pendingGroupIds.size < 2 ? "disabled" : ""}>Criar Sequência${d.pendingGroupIds.size >= 2 ? ` (${d.pendingGroupIds.size}) ✓` : ""}</button>
          </div>
        </div>

        <div class="guide-groups-bar" id="guide-groups-bar"></div>
        <div class="guide-takes-grid" id="guide-takes-grid"></div>
      </div>

      <!-- COLUNA DIREITA: EDITOR DE FICHA TÉCNICA & LINKS -->
      <aside class="admin-editor-card" id="admin-editor-card">
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;">
          <div>
            <div class="eyebrow" style="margin-bottom:6px;">Ficha Técnica & Links</div>
            <h3 style="font-family:var(--font-display);font-size:1.25rem;font-weight:500;">${escapeHtml(d.title || d.id)}</h3>
          </div>
          <button type="button" class="mobile-ficha-close" id="mobile-ficha-close">Fechar ✕</button>
        </div>

        <label class="admin-field">
          <span>Título do Projeto</span>
          <input type="text" id="ed-title" value="${escapeHtml(d.title)}" />
        </label>

        <div class="admin-field">
          <span>Categorias (1 ou mais)</span>
          <div class="admin-categories-pills" id="ed-categories-group">
            ${categories
              .map((c) => {
                const checked = Array.isArray(d.categories) ? d.categories.includes(c) : d.category === c;
                return `<label class="admin-cat-pill"><input type="checkbox" class="ed-cat-checkbox" value="${escapeHtml(c)}" ${checked ? "checked" : ""} /><span>${escapeHtml(c)}</span></label>`;
              })
              .join("")}
          </div>
        </div>

        <div class="admin-editor-grid-2">
          <label class="admin-field">
            <span>Ano</span>
            <input type="text" id="ed-year" value="${escapeHtml(d.year)}" />
          </label>
          <label class="admin-field">
            <span>Aspect Ratio</span>
            <input type="text" id="ed-aspect" value="${escapeHtml(d.aspectRatio)}" />
          </label>
        </div>

        <label class="admin-field">
          <span>Cliente / Produção</span>
          <input type="text" id="ed-client" value="${escapeHtml(d.client)}" />
        </label>

        <label class="admin-field">
          <span>Câmeras</span>
          <input type="text" id="ed-camera" value="${escapeHtml(d.camera)}" />
        </label>

        <label class="admin-field">
          <span>Lentes</span>
          <input type="text" id="ed-lenses" value="${escapeHtml(d.lenses)}" />
        </label>

        <label class="admin-field">
          <span>Status / Circulação</span>
          <input type="text" id="ed-status" value="${escapeHtml(d.status)}" />
        </label>

        <label class="admin-checkbox-row">
          <input type="checkbox" id="ed-hidden" ${d.hidden ? "checked" : ""} />
          <span>Projeto oculto (revelado só ao buscar na Galeria)</span>
        </label>

        <label class="admin-field">
          <span>Sinopse Curta (Logline)</span>
          <textarea id="ed-logline" rows="2">${escapeHtml(d.logline)}</textarea>
        </label>

        <label class="admin-field">
          <span>Sinopse Completa</span>
          <textarea id="ed-synopsis" rows="3">${escapeHtml(d.synopsis)}</textarea>
        </label>

        <label class="admin-field">
          <span>Nota de Direção & Óptica</span>
          <textarea id="ed-director-note" rows="2">${escapeHtml(d.directorNote)}</textarea>
        </label>

        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <span class="mono" style="font-size:0.68rem;letter-spacing:0.14em;text-transform:uppercase;color:var(--fg-muted);">Créditos de Set</span>
            <button type="button" class="btn btn-ghost btn-sm" id="ed-add-credit">+ Adicionar</button>
          </div>
          <div class="admin-credits-list" id="ed-credits-list"></div>
        </div>

        <div style="padding-top:12px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:12px;">
          <div class="eyebrow">Links Úteis & Making-of</div>

          <label class="admin-field">
            <span>Link do Filme (YouTube)</span>
            <input type="url" id="ed-youtube" value="${escapeHtml(d.youtubeUrl)}" placeholder="https://www.youtube.com/watch?v=..." />
          </label>

          <label class="admin-field">
            <span>Link do Projeto no Ar</span>
            <input type="url" id="ed-live-url" value="${escapeHtml(d.liveUrl)}" placeholder="https://..." />
          </label>

          <div class="admin-editor-grid-2">
            <label class="admin-field">
              <span>Pool de Making-of</span>
              <select id="ed-makingof-pool">
                <option value="">Nenhum</option>
                ${poolKeys
                  .map((k) => `<option value="${escapeHtml(k)}" ${d.makingOfPool === k ? "selected" : ""}>${escapeHtml(k)}</option>`)
                  .join("")}
              </select>
            </label>
            <label class="admin-field">
              <span>Formato Making-of</span>
              <select id="ed-makingof-orient">
                <option value="auto" ${d.makingOfOrientation === "auto" ? "selected" : ""}>Automático</option>
                <option value="horizontal" ${d.makingOfOrientation === "horizontal" ? "selected" : ""}>Horizontal (16:9)</option>
                <option value="vertical" ${d.makingOfOrientation === "vertical" ? "selected" : ""}>Vertical (9:16)</option>
              </select>
            </label>
          </div>

          <label class="admin-field">
            <span>Links de Making-of (1 por linha: YouTube, Shorts, Instagram ou Drive)</span>
            <textarea id="ed-makingof-urls" rows="3" placeholder="https://youtube.com/...">${escapeHtml(d.makingOfUrls)}</textarea>
          </label>
        </div>

        <div class="admin-editor-actions">
          <button type="button" class="btn btn-ghost btn-sm" id="ed-save-local">Salvar Rascunho</button>
          <button type="button" class="btn btn-ghost btn-sm" id="ed-copy-json">Copiar JSON</button>
          <button type="button" class="btn btn-ghost btn-sm" id="ed-download-json">Baixar JSON</button>
          <button type="button" class="btn btn-primary btn-sm" id="ed-publish-site">Publicar no Site ↑</button>
        </div>
        <div class="admin-publish-status" id="ed-publish-status" hidden></div>
      </aside>
    </div>

    <div class="mobile-ficha-bar" id="mobile-ficha-bar">
      <div class="mobile-ficha-bar-info">
        <div class="mobile-ficha-bar-title">${escapeHtml(d.title || d.id)}</div>
        <div class="mobile-ficha-bar-sub">${escapeHtml((d.categories || [d.category]).filter(Boolean).join(" · "))} · ${escapeHtml(d.year || "")}</div>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" id="mobile-ficha-open">Ficha</button>
      <button type="button" class="btn btn-primary btn-sm" id="mobile-ficha-publish">Publicar ↑</button>
    </div>
  `;

  bindGuideToolbar();
  renderGuideTakes();
  renderCreditsEditor();
  bindEditorActions();
}

function commitPendingGroup() {
  if (!activeDraftState) return;
  const rawIds = Array.from(activeDraftState.pendingGroupIds);
  if (rawIds.length < 2) {
    activeDraftState.pendingGroupIds.clear();
    refreshGuideTakesStateUI();
    return;
  }
  // Keep takes in natural timeline order
  const takeOrder = new Map(activeDraftState.takes.map((t, i) => [t.id, i]));
  const ids = rawIds.sort((a, b) => (takeOrder.get(a) ?? 0) - (takeOrder.get(b) ?? 0));

  activeDraftState.groups.forEach((g) => {
    g.takeIds = g.takeIds.filter((tid) => !ids.includes(tid));
  });
  activeDraftState.groups = activeDraftState.groups.filter((g) => g.takeIds.length >= 2);
  const num = String(activeDraftState.groups.length + 1).padStart(2, "0");
  activeDraftState.groups.push({ id: `seq-${Date.now()}`, label: `SEQ ${num}`, takeIds: ids });
  ids.forEach((tid) => activeDraftState.selectedSet.delete(tid));
  activeDraftState.pendingGroupIds.clear();
  activeDraftState.groupMode = false;
  refreshGuideTakesStateUI();
  showToast(`Sequência ${num} criada com ${ids.length} takes.`);
}

let _cmdReleaseBound = false;
function bindCmdGroupRelease() {
  if (_cmdReleaseBound) return;
  _cmdReleaseBound = true;
  window.addEventListener("keyup", (e) => {
    if (!activeDraftState || activeDraftState.groupMode) return;
    if (e.key === "Meta" || e.key === "Control") {
      if (activeDraftState.pendingGroupIds.size >= 2) {
        commitPendingGroup();
      } else if (activeDraftState.pendingGroupIds.size === 1) {
        activeDraftState.pendingGroupIds.clear();
        refreshGuideTakesStateUI();
      }
    }
  });
}

function bindGuideToolbar() {
  bindCmdGroupRelease();
  const autoplayBtn = document.getElementById("guide-autoplay-toggle");
  const selectAllBtn = document.getElementById("guide-select-all");
  const clearAllBtn = document.getElementById("guide-clear-all");
  const groupModeBtn = document.getElementById("guide-toggle-group-mode");
  const commitGroupBtn = document.getElementById("guide-commit-group");
  const mobileOpenBtn = document.getElementById("mobile-ficha-open");
  const mobileCloseBtn = document.getElementById("mobile-ficha-close");
  const mobilePublishBtn = document.getElementById("mobile-ficha-publish");
  const editorCard = document.getElementById("admin-editor-card");

  if (autoplayBtn) {
    autoplayBtn.addEventListener("click", () => {
      syncFormToState();
      activeDraftState.autoplayEnabled = !activeDraftState.autoplayEnabled;
      renderGuideWorkspace();
      showToast(activeDraftState.autoplayEnabled ? "Autoplay ativado nos takes visíveis." : "Autoplay pausado (modo hover/clique).");
    });
  }
  if (selectAllBtn) {
    selectAllBtn.addEventListener("click", () => {
      activeDraftState.takes.forEach((t) => activeDraftState.selectedSet.add(t.id));
      refreshGuideTakesStateUI();
    });
  }
  if (clearAllBtn) {
    clearAllBtn.addEventListener("click", () => {
      activeDraftState.selectedSet.clear();
      activeDraftState.groups = [];
      activeDraftState.pendingGroupIds.clear();
      activeDraftState.groupMode = false;
      refreshGuideTakesStateUI();
    });
  }
  if (groupModeBtn) {
    groupModeBtn.addEventListener("click", () => {
      activeDraftState.groupMode = !activeDraftState.groupMode;
      if (!activeDraftState.groupMode) {
        activeDraftState.pendingGroupIds.clear();
      }
      refreshGuideTakesStateUI();
    });
  }
  if (commitGroupBtn) {
    commitGroupBtn.addEventListener("click", commitPendingGroup);
  }
  if (mobileOpenBtn && editorCard) {
    mobileOpenBtn.addEventListener("click", () => {
      editorCard.classList.add("is-sheet-open");
    });
  }
  if (mobileCloseBtn && editorCard) {
    mobileCloseBtn.addEventListener("click", () => {
      editorCard.classList.remove("is-sheet-open");
    });
  }
  if (mobilePublishBtn) {
    mobilePublishBtn.addEventListener("click", () => {
      const pubBtn = document.getElementById("ed-publish-site");
      if (pubBtn) pubBtn.click();
    });
  }
}

function refreshGuideTakesStateUI() {
  const gridEl = document.getElementById("guide-takes-grid");
  const statsEl = document.getElementById("guide-stats-text");
  const groupsBar = document.getElementById("guide-groups-bar");
  const groupModeBtn = document.getElementById("guide-toggle-group-mode");
  const commitGroupBtn = document.getElementById("guide-commit-group");
  if (!activeDraftState) return;

  const d = activeDraftState;
  const groupedCount = d.groups.reduce((acc, g) => acc + g.takeIds.length, 0);
  if (statsEl) {
    statsEl.innerHTML = `${d.takes.length} takes · ${d.selectedSet.size} sel. · ${d.groups.length} seq. (${groupedCount}) <span class="guide-desktop-hint" style="opacity:0.6;">· Segure ⌘/Ctrl + clique para agrupar</span>`;
  }

  if (groupModeBtn) {
    groupModeBtn.className = `btn ${d.groupMode ? "btn-primary" : "btn-ghost"} btn-sm`;
    groupModeBtn.textContent = d.groupMode
      ? `Agrupando (${d.pendingGroupIds.size})`
      : d.pendingGroupIds.size > 0
        ? `Agrupar Seq. (${d.pendingGroupIds.size})`
        : "Modo Agrupar Sequência";
  }

  if (commitGroupBtn) {
    commitGroupBtn.hidden = !d.groupMode;
    commitGroupBtn.disabled = d.pendingGroupIds.size < 2;
    commitGroupBtn.textContent = `Criar Sequência${d.pendingGroupIds.size >= 2 ? ` (${d.pendingGroupIds.size}) ✓` : ""}`;
  }

  if (groupsBar) {
    groupsBar.innerHTML = d.groups
      .map(
        (g, idx) => `
      <span class="guide-group-chip">
        <span>${escapeHtml(g.label)} (${g.takeIds.length} takes)</span>
        <button type="button" data-ungroup="${idx}" title="Desfazer sequência">×</button>
      </span>`
      )
      .join("");

    groupsBar.querySelectorAll("[data-ungroup]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const i = Number(btn.dataset.ungroup);
        activeDraftState.groups.splice(i, 1);
        refreshGuideTakesStateUI();
      });
    });
  }

  if (!gridEl) return;
  const takeIndexMap = new Map(d.takes.map((t) => [t.id, t.index || ""]));
  gridEl.querySelectorAll("[data-take-id]").forEach((card) => {
    const tid = card.dataset.takeId;
    const grp = getGroupForTake(tid);
    const isSelected = d.selectedSet.has(tid);
    const isPending = d.pendingGroupIds.has(tid);
    card.classList.toggle("is-selected", isSelected);
    card.classList.toggle("is-grouped", Boolean(grp));
    card.classList.toggle("is-group-pending", isPending);
    const badgeEl = card.querySelector(".guide-pill-check");
    if (badgeEl) {
      badgeEl.textContent = grp
        ? grp.label
        : isPending
          ? "AGRUPAR"
          : isSelected
            ? "✓"
            : `#${takeIndexMap.get(tid) ?? ""}`;
    }
  });
}

function renderGuideTakes() {
  const gridEl = document.getElementById("guide-takes-grid");
  if (!gridEl || !activeDraftState) return;

  const d = activeDraftState;
  refreshGuideTakesStateUI();

  if (takeAutoplayObserver) {
    takeAutoplayObserver.disconnect();
    takeAutoplayObserver = null;
  }
  if (takeAutoplayCleanup) {
    takeAutoplayCleanup();
    takeAutoplayCleanup = null;
  }

  if (!d.takes.length) {
    gridEl.innerHTML = `<div class="admin-empty-box"><p style="color:var(--fg-muted);font-size:0.88rem;">Nenhum take carregado neste projeto ainda. Os campos da ficha técnica ao lado podem ser editados normalmente.</p></div>`;
    return;
  }

  const cacheBust = d.createdAt ? `?v=${encodeURIComponent(d.createdAt)}` : "";
  gridEl.innerHTML = d.takes
    .map((take) => {
      const grp = getGroupForTake(take.id);
      const isSelected = d.selectedSet.has(take.id);
      const isPending = d.pendingGroupIds.has(take.id);
      const ratioParts = String(take.aspect || "16 / 9").match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
      const isVert = ratioParts && Number(ratioParts[1]) < Number(ratioParts[2]);
      const badgeLabel = grp ? grp.label : isPending ? "AGRUPAR" : isSelected ? "✓" : `#${take.index || ""}`;
      const imgUrl = take.image ? `${take.image}${cacheBust}` : "";
      const vidUrl = take.video ? `${take.video}${cacheBust}` : "";

      return `
        <article class="guide-take-card ${isVert ? "is-vertical" : ""} ${isSelected ? "is-selected" : ""} ${grp ? "is-grouped" : ""} ${isPending ? "is-group-pending" : ""}" data-take-id="${escapeHtml(take.id)}" data-video-src="${escapeHtml(vidUrl)}">
          <div class="guide-take-media">
            <img src="${escapeHtml(imgUrl)}" alt="${escapeHtml(take.title)}" loading="lazy" />
            <div class="guide-take-badge-top">
              <span class="guide-pill guide-pill-check">${escapeHtml(badgeLabel)}</span>
            </div>
            ${vidUrl ? `<button type="button" class="guide-preview-btn" data-preview-video="${escapeHtml(vidUrl)}" title="Pré-visualizar vídeo">▶</button>` : ""}
          </div>
          <div class="guide-take-meta">
            <div class="guide-take-title" title="${escapeHtml(take.title)}">${escapeHtml(take.title)}</div>
            <div class="guide-take-tc">${escapeHtml(take.timecode || "")}</div>
          </div>
        </article>`;
    })
    .join("");

  const cachedVideoCards = new Set();

  const unloadTakePreview = (card) => {
    const mediaEl = card.querySelector(".guide-take-media");
    const btn = card.querySelector("[data-preview-video]");
    const vid = mediaEl && mediaEl.querySelector("video");
    cachedVideoCards.delete(card);
    if (vid) {
      try {
        vid.pause();
        vid.removeAttribute("src");
        vid.load();
      } catch (_) {}
      vid.remove();
    }
    if (btn) btn.textContent = "▶";
  };

  const pauseTakePreview = (card) => {
    const mediaEl = card.querySelector(".guide-take-media");
    const btn = card.querySelector("[data-preview-video]");
    const vid = mediaEl && mediaEl.querySelector("video");
    if (vid && !vid.paused) {
      try {
        vid.pause();
      } catch (_) {}
    }
    if (btn) btn.textContent = "▶";
  };

  const evictExcessWarmCache = () => {
    const maxWarmCached = window.innerWidth <= 768 ? 36 : 96;
    if (cachedVideoCards.size <= maxWarmCached) return;
    const vpCenter = window.innerHeight * 0.5;
    const sorted = Array.from(cachedVideoCards)
      .filter((c) => c.isConnected)
      .map((c) => {
        const r = c.getBoundingClientRect();
        return { card: c, dist: Math.abs(r.top + r.height * 0.5 - vpCenter) };
      })
      .sort((a, b) => b.dist - a.dist);

    const toEvict = cachedVideoCards.size - maxWarmCached;
    for (let i = 0; i < toEvict && i < sorted.length; i++) {
      const target = sorted[i].card;
      const vid = target.querySelector(".guide-take-media video");
      if (!vid || vid.paused) {
        unloadTakePreview(target);
      }
    }
  };

  const startTakeHoverPreview = (card) => {
    const src = card.dataset.videoSrc;
    const mediaEl = card.querySelector(".guide-take-media");
    const btn = card.querySelector("[data-preview-video]");
    if (!src || !mediaEl) return;

    let vid = mediaEl.querySelector("video");
    if (vid) {
      cachedVideoCards.add(card);
      if (vid.paused) {
        const p = vid.play();
        if (p && typeof p.catch === "function") p.catch(() => {});
      }
      if (btn) btn.textContent = "■";
      return;
    }

    vid = document.createElement("video");
    vid.preload = "auto";
    vid.autoplay = true;
    vid.loop = true;
    vid.muted = true;
    vid.defaultMuted = true;
    vid.playsInline = true;
    vid.setAttribute("muted", "");
    vid.setAttribute("autoplay", "");
    vid.setAttribute("loop", "");
    vid.setAttribute("playsinline", "");
    vid.setAttribute("webkit-playsinline", "");
    vid.src = src;

    vid.addEventListener("playing", () => {
      if (btn) btn.textContent = "■";
    });
    vid.addEventListener("error", () => {
      unloadTakePreview(card);
    });

    mediaEl.appendChild(vid);
    cachedVideoCards.add(card);
    const p = vid.play();
    if (p && typeof p.catch === "function") {
      p.catch(() => {});
    }
    evictExcessWarmCache();
  };

  if (d.autoplayEnabled && typeof IntersectionObserver !== "undefined") {
    const nearCards = new Set();
    let rafId = 0;

    const syncVisibleAutoplay = () => {
      rafId = 0;
      const vh = window.innerHeight || 900;
      const vpCenter = vh * 0.5;
      const maxConcurrent = window.innerWidth <= 768 ? 16 : 36;

      const ranked = Array.from(nearCards)
        .filter((c) => c.isConnected)
        .map((c) => {
          const r = c.getBoundingClientRect();
          const onScreen = r.bottom > 0 && r.top < vh;
          const dist = Math.abs(r.top + r.height * 0.5 - vpCenter);
          return { card: c, onScreen, dist };
        })
        .sort((a, b) => {
          if (a.onScreen !== b.onScreen) return a.onScreen ? -1 : 1;
          return a.dist - b.dist;
        });

      const allowed = new Set(ranked.slice(0, maxConcurrent).map((x) => x.card));

      // Pause any currently cached video that is no longer in the active allowed set (keeping its warm buffer)
      cachedVideoCards.forEach((c) => {
        if (!allowed.has(c) && !c.matches(":hover")) {
          pauseTakePreview(c);
        }
      });

      allowed.forEach((c) => startTakeHoverPreview(c));
      evictExcessWarmCache();
    };

    const scheduleAutoplaySync = () => {
      if (!rafId) {
        rafId = requestAnimationFrame(syncVisibleAutoplay);
      }
    };

    takeAutoplayObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            nearCards.add(entry.target);
          } else {
            nearCards.delete(entry.target);
            pauseTakePreview(entry.target);
          }
        });
        scheduleAutoplaySync();
      },
      { rootMargin: "600px 0px", threshold: 0.01 }
    );

    window.addEventListener("scroll", scheduleAutoplaySync, { passive: true });
    window.addEventListener("resize", scheduleAutoplaySync, { passive: true });
    takeAutoplayCleanup = () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", scheduleAutoplaySync);
      window.removeEventListener("resize", scheduleAutoplaySync);
    };
  }

  gridEl.querySelectorAll("[data-take-id]").forEach((card) => {
    if (takeAutoplayObserver) {
      takeAutoplayObserver.observe(card);
      card.addEventListener("mouseenter", () => startTakeHoverPreview(card));
    } else {
      card.addEventListener("mouseenter", () => startTakeHoverPreview(card));
      card.addEventListener("mouseleave", () => pauseTakePreview(card));
    }
    card.addEventListener("click", (e) => {
      if (e.target.closest("[data-preview-video]")) return;
      const tid = card.dataset.takeId;
      if (e.metaKey || e.ctrlKey || d.groupMode) {
        if (d.pendingGroupIds.has(tid)) d.pendingGroupIds.delete(tid);
        else d.pendingGroupIds.add(tid);
        refreshGuideTakesStateUI();
        return;
      }
      if (getGroupForTake(tid)) {
        showToast("Este take já pertence a uma sequência. Clique no × acima para separar.");
        return;
      }
      if (d.selectedSet.has(tid)) d.selectedSet.delete(tid);
      else d.selectedSet.add(tid);
      refreshGuideTakesStateUI();
    });
  });

  gridEl.querySelectorAll("[data-preview-video]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const card = btn.closest("[data-take-id]");
      if (!card) return;
      const vid = card.querySelector(".guide-take-media video");
      if (vid && !vid.paused) {
        pauseTakePreview(card);
      } else {
        startTakeHoverPreview(card);
      }
    });
  });
}

function renderCreditsEditor() {
  const listEl = document.getElementById("ed-credits-list");
  if (!listEl || !activeDraftState) return;

  listEl.innerHTML = activeDraftState.credits
    .map(
      (c, idx) => `
      <div class="admin-credit-row" data-credit-idx="${idx}">
        <input type="text" class="ed-credit-role" value="${escapeHtml(c.role)}" placeholder="Função" />
        <input type="text" class="ed-credit-name" value="${escapeHtml(c.name)}" placeholder="Nome(s)" />
        <button type="button" class="admin-credit-remove" data-remove-credit="${idx}" title="Remover crédito">×</button>
      </div>`
    )
    .join("");

  listEl.querySelectorAll("[data-remove-credit]").forEach((btn) => {
    btn.addEventListener("click", () => {
      syncFormToState();
      activeDraftState.credits.splice(Number(btn.dataset.removeCredit), 1);
      renderCreditsEditor();
    });
  });
}

function syncFormToState() {
  if (!activeDraftState) return;
  const val = (id) => {
    const el = document.getElementById(id);
    return el ? el.value.trim() : "";
  };
  activeDraftState.title = val("ed-title");
  const checkedCats = Array.from(document.querySelectorAll("#ed-categories-group .ed-cat-checkbox:checked"))
    .map((el) => el.value.trim())
    .filter(Boolean);
  activeDraftState.categories = checkedCats.length ? checkedCats : ["Publicidade"];
  activeDraftState.category = activeDraftState.categories[0];
  activeDraftState.year = val("ed-year");
  activeDraftState.client = val("ed-client");
  activeDraftState.aspectRatio = val("ed-aspect");
  activeDraftState.camera = val("ed-camera");
  activeDraftState.lenses = val("ed-lenses");
  activeDraftState.status = val("ed-status");
  activeDraftState.hidden = Boolean(document.getElementById("ed-hidden")?.checked);
  activeDraftState.logline = val("ed-logline");
  activeDraftState.synopsis = val("ed-synopsis");
  activeDraftState.directorNote = val("ed-director-note");
  activeDraftState.youtubeUrl = val("ed-youtube");
  activeDraftState.liveUrl = val("ed-live-url");
  activeDraftState.makingOfPool = val("ed-makingof-pool");
  activeDraftState.makingOfOrientation = val("ed-makingof-orient") || "auto";
  activeDraftState.makingOfUrls = val("ed-makingof-urls");

  const rows = document.querySelectorAll("#ed-credits-list .admin-credit-row");
  if (rows.length) {
    activeDraftState.credits = Array.from(rows)
      .map((row) => ({
        role: row.querySelector(".ed-credit-role")?.value.trim() || "",
        name: row.querySelector(".ed-credit-name")?.value.trim() || ""
      }))
      .filter((c) => c.role || c.name);
  }
}

function buildExportPayload() {
  syncFormToState();
  const d = activeDraftState;
  const urls = d.makingOfUrls
    .split(/\n+/)
    .map((u) => u.trim())
    .filter(Boolean);
  const orient = d.makingOfOrientation !== "auto" ? d.makingOfOrientation : undefined;
  const makingOf =
    urls.length === 1
      ? orient
        ? { url: urls[0], orientation: orient }
        : urls[0]
      : urls.length > 1
        ? urls.map((u) => (orient ? { url: u, orientation: orient } : u))
        : undefined;

  return {
    id: d.id,
    title: d.title,
    category: d.category,
    categories: Array.isArray(d.categories) && d.categories.length ? d.categories : [d.category].filter(Boolean),
    year: d.year,
    client: d.client,
    aspectRatio: d.aspectRatio,
    camera: d.camera,
    lenses: d.lenses,
    status: d.status,
    hidden: d.hidden,
    logline: d.logline,
    synopsis: d.synopsis,
    directorNote: d.directorNote,
    youtubeUrl: d.youtubeUrl,
    liveUrl: d.liveUrl,
    makingOfPool: d.makingOfPool || undefined,
    makingOf,
    credits: d.credits,
    curation: {
      selectedTakeIds: Array.from(d.selectedSet),
      sequences: d.groups
    }
  };
}

function bindEditorActions() {
  const addCreditBtn = document.getElementById("ed-add-credit");
  const saveLocalBtn = document.getElementById("ed-save-local");
  const copyJsonBtn = document.getElementById("ed-copy-json");
  const dlJsonBtn = document.getElementById("ed-download-json");
  const publishBtn = document.getElementById("ed-publish-site");

  if (addCreditBtn) {
    addCreditBtn.addEventListener("click", () => {
      syncFormToState();
      activeDraftState.credits.push({ role: "", name: "" });
      renderCreditsEditor();
    });
  }

  if (saveLocalBtn) {
    saveLocalBtn.addEventListener("click", () => {
      syncFormToState();
      const toStore = {
        ...activeDraftState,
        selectedIds: Array.from(activeDraftState.selectedSet),
        selectedSet: undefined,
        pendingGroupIds: undefined
      };
      localStorage.setItem(STORAGE_KEY_PREFIX + activeDraftState.id, JSON.stringify(toStore));
      showToast("Rascunho salvo no navegador.");
    });
  }

  if (copyJsonBtn) {
    copyJsonBtn.addEventListener("click", async () => {
      const json = JSON.stringify(buildExportPayload(), null, 2);
      try {
        await navigator.clipboard.writeText(json);
        showToast("JSON copiado para a área de transferência.");
      } catch (_) {
        showToast("Use Baixar Pacote JSON.");
      }
    });
  }

  if (dlJsonBtn) {
    dlJsonBtn.addEventListener("click", () => {
      const payload = buildExportPayload();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${payload.id || "projeto"}_curado.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast("Pacote JSON baixado.");
    });
  }

  if (publishBtn) {
    publishBtn.addEventListener("click", publishCurrentDraftToGitHub);
  }
}

function getStoredGhToken() {
  return (localStorage.getItem(GH_TOKEN_STORAGE_KEY) || "").trim();
}

function updateGitHubTokenButtonLabel() {
  const btn = document.getElementById("admin-gh-token-btn");
  if (!btn) return;
  const hasToken = Boolean(getStoredGhToken());
  const isMobile = window.innerWidth <= 768;
  btn.textContent = hasToken ? (isMobile ? "GH ✓" : "GitHub ✓") : (isMobile ? "GH" : "Configurar GitHub");
}

function promptForGitHubToken() {
  const current = getStoredGhToken();
  const entered = window.prompt(
    "Cole seu Token do GitHub (com permissão workflow / Actions: Read & write) para publicar direto do Portal.\n\nEle fica salvo apenas no seu navegador:",
    current
  );
  if (entered === null) return current;
  const cleaned = entered.trim();
  if (cleaned) {
    localStorage.setItem(GH_TOKEN_STORAGE_KEY, cleaned);
    showToast("Token do GitHub salvo neste navegador.");
  } else {
    localStorage.removeItem(GH_TOKEN_STORAGE_KEY);
    showToast("Token do GitHub removido.");
  }
  updateGitHubTokenButtonLabel();
  return cleaned;
}

function initGitHubTokenButton() {
  updateGitHubTokenButtonLabel();
  const btn = document.getElementById("admin-gh-token-btn");
  if (btn) {
    btn.addEventListener("click", promptForGitHubToken);
  }
}

async function publishCurrentDraftToGitHub() {
  if (!activeDraftState) return;
  const payload = buildExportPayload();
  const isLoadedDraft = loadedDrafts.some((d) => d.id === payload.id);

  if (isLoadedDraft) {
    const totalSelected =
      (payload.curation.selectedTakeIds || []).length + (payload.curation.sequences || []).length;
    if (totalSelected === 0) {
      showToast("Selecione pelo menos 1 take ou sequência antes de publicar.");
      return;
    }
  }

  let token = getStoredGhToken();
  if (!token) {
    token = promptForGitHubToken();
    if (!token) return;
  }

  const publishBtn = document.getElementById("ed-publish-site");
  const statusEl = document.getElementById("ed-publish-status");
  if (publishBtn) {
    publishBtn.disabled = true;
    publishBtn.textContent = "Publicando...";
  }
  if (statusEl) {
    statusEl.hidden = false;
    statusEl.textContent = "Disparando publicação automática no GitHub Actions...";
  }

  try {
    const dispatchedAt = Date.now();
    const res = await fetch(
      `https://api.github.com/repos/${GH_REPO}/actions/workflows/${PUBLISH_WORKFLOW_FILE}/dispatches`,
      {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          ref: "main",
          inputs: { payload_json: JSON.stringify(payload) }
        })
      }
    );

    if (!res.ok) {
      const errText = await res.text();
      if (res.status === 401 || res.status === 403) {
        throw new Error("Token do GitHub inválido ou sem permissão de Actions/workflow.");
      }
      throw new Error(`Erro GitHub (${res.status}): ${errText.slice(0, 140)}`);
    }

    if (statusEl) {
      statusEl.innerHTML =
        `Workflow iniciado! Gerando takes/sequências e atualizando o site... ` +
        `<a href="https://github.com/${GH_REPO}/actions/workflows/${PUBLISH_WORKFLOW_FILE}" target="_blank" rel="noopener noreferrer">Acompanhar ↗</a>`;
    }
    showToast("Publicação iniciada no GitHub Actions!");
    pollPublishRun(payload.id, dispatchedAt, token, statusEl, publishBtn);
  } catch (err) {
    if (statusEl) {
      statusEl.hidden = false;
      statusEl.textContent = err.message || "Falha ao disparar publicação.";
    }
    showToast("Falha ao disparar publicação.");
    if (publishBtn) {
      publishBtn.disabled = false;
      publishBtn.textContent = "Publicar no Site ↑";
    }
  }
}

async function pollPublishRun(projectId, dispatchedAt, token, statusEl, publishBtn) {
  for (let attempt = 0; attempt < 36; attempt++) {
    await new Promise((r) => setTimeout(r, 5000));
    try {
      const res = await fetch(
        `https://api.github.com/repos/${GH_REPO}/actions/workflows/${PUBLISH_WORKFLOW_FILE}/runs?per_page=3`,
        {
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`
          }
        }
      );
      if (!res.ok) continue;
      const data = await res.json();
      const run = (data.workflow_runs || []).find(
        (r) => new Date(r.created_at).getTime() >= dispatchedAt - 15000
      );
      if (!run) continue;

      if (run.status === "completed") {
        if (run.conclusion === "success") {
          localStorage.removeItem(STORAGE_KEY_PREFIX + projectId);
          if (statusEl) {
            statusEl.innerHTML =
              `Publicado com sucesso! O GitHub Pages entra no ar em ~1 minuto: ` +
              `<a href="projeto.html?id=${encodeURIComponent(projectId)}" target="_blank" rel="noopener noreferrer">Abrir página do projeto ↗</a>`;
          }
          showToast("Projeto publicado!");
        } else {
          if (statusEl) {
            statusEl.innerHTML =
              `Publicação terminou com status "${escapeHtml(run.conclusion)}". ` +
              `<a href="${escapeHtml(run.html_url)}" target="_blank" rel="noopener noreferrer">Ver log no GitHub ↗</a>`;
          }
        }
        if (publishBtn) {
          publishBtn.disabled = false;
          publishBtn.textContent = "Publicar no Site ↑";
        }
        return;
      }
    } catch (_) {}
  }

  if (publishBtn) {
    publishBtn.disabled = false;
    publishBtn.textContent = "Publicar no Site ↑";
  }
}

// =========================================================================
// PROJETOS PUBLICADOS (EDIÇÃO DE FICHA TÉCNICA & LINKS)
// =========================================================================
function renderPublishedProjects() {
  const listEl = document.getElementById("admin-projects-list");
  const countEl = document.getElementById("admin-projects-count");
  if (!listEl) return;

  const projects = window.AWA_PROJECTS || [];
  const shots = window.AWA_SHOTS || [];
  const q = (document.getElementById("admin-proj-search")?.value || "").trim().toLowerCase();
  const vis = document.getElementById("admin-proj-visibility")?.value || "all";

  const filtered = projects.filter((p) => {
    if (vis === "public" && p.hidden) return false;
    if (vis === "hidden" && !p.hidden) return false;
    if (!q) return true;
    const cats = Array.isArray(p.categories) && p.categories.length ? p.categories : [p.category].filter(Boolean);
    return [p.title, p.client, p.year, ...cats, p.id].join(" ").toLowerCase().includes(q);
  });

  if (countEl) countEl.textContent = String(filtered.length);

  listEl.innerHTML = filtered
    .map((p) => {
      const takeCount = shots.filter((s) => s.projectId === p.id).length;
      const catsLabel = (Array.isArray(p.categories) && p.categories.length ? p.categories : [p.category].filter(Boolean)).join(" · ");
      return `
        <article class="admin-proj-item">
          <div class="admin-proj-item-head">
            <h3 class="admin-proj-item-title">${escapeHtml(p.title)}</h3>
            <span class="news-tag">${p.hidden ? "OCULTO" : "PÚBLICO"}</span>
          </div>
          <div class="mono" style="font-size:0.7rem;color:var(--fg-muted);">
            ${escapeHtml(p.year)} · ${escapeHtml(catsLabel)} · ${takeCount} takes
          </div>
          <div class="admin-proj-item-foot">
            <a href="projeto.html?id=${encodeURIComponent(p.id)}" target="_blank" rel="noopener noreferrer" class="mono" style="font-size:0.72rem;text-decoration:underline;">Abrir página ↗</a>
            <button type="button" class="btn btn-primary btn-sm" data-edit-project="${escapeHtml(p.id)}">Editar Ficha</button>
          </div>
        </article>`;
    })
    .join("");

  listEl.querySelectorAll("[data-edit-project]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const proj = projects.find((p) => p.id === btn.dataset.editProject);
      if (!proj) return;
      const projTakes = shots
        .filter((s) => s.projectId === proj.id)
        .map((s, idx) => ({
          id: s.id,
          index: idx + 1,
          title: s.title,
          timecode: s.timecode,
          image: s.image,
          video: s.video,
          aspect: s.aspect || "16 / 9"
        }));
      openGuideForDraft(buildDraftFromProject(proj, projTakes));
    });
  });
}

// =========================================================================
// CONTADOR DE MOEDAS & CRÉDITOS IA (admin/ai_usage.json)
// =========================================================================
async function loadAiUsage() {
  let usage = {
    usdToBrl: 5.8,
    monthlyBudgetUsd: 10.0,
    model: "gemini-2.5-flash",
    totalRequests: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCostUsd: 0.0,
    entries: []
  };

  try {
    const res = await fetch(`admin/ai_usage.json?ts=${Date.now()}`);
    if (res.ok) {
      const data = await res.json();
      usage = { ...usage, ...data };
    }
  } catch (_) {}

  const storedBudget = Number(localStorage.getItem(AI_BUDGET_STORAGE_KEY));
  if (Number.isFinite(storedBudget) && storedBudget >= 0 && localStorage.getItem(AI_BUDGET_STORAGE_KEY) !== null) {
    usage.monthlyBudgetUsd = storedBudget;
  }

  renderAiUsage(usage);
}

function renderAiUsage(usage) {
  const pillEl = document.getElementById("admin-ai-pill");
  const statsEl = document.getElementById("ai-usage-stats");
  const barEl = document.getElementById("ai-usage-bar");
  const logEl = document.getElementById("ai-usage-log");
  const budgetInput = document.getElementById("ai-budget-input");
  const budgetSaveBtn = document.getElementById("ai-budget-save");

  const spentUsd = Number(usage.totalCostUsd || 0);
  const budgetUsd = Math.max(0, Number(usage.monthlyBudgetUsd || 0));
  const rate = Number(usage.usdToBrl || 5.8);
  const remainingUsd = Math.max(0, budgetUsd - spentUsd);
  const pct = budgetUsd > 0 ? Math.min(100, Math.round((spentUsd / budgetUsd) * 100)) : 0;
  const spentBrl = (spentUsd * rate).toFixed(2).replace(".", ",");
  const remainingBrl = (remainingUsd * rate).toFixed(2).replace(".", ",");

  if (pillEl) {
    pillEl.textContent =
      window.innerWidth <= 768
        ? `IA · $${spentUsd.toFixed(2)}`
        : `IA · $${spentUsd.toFixed(2)} / $${budgetUsd.toFixed(2)}`;
  }

  if (budgetInput) {
    budgetInput.value = budgetUsd.toFixed(2);
  }

  if (budgetSaveBtn && budgetInput && !budgetSaveBtn.dataset.bound) {
    budgetSaveBtn.dataset.bound = "1";
    budgetSaveBtn.addEventListener("click", () => {
      const next = Math.max(0, Number(budgetInput.value) || 0);
      localStorage.setItem(AI_BUDGET_STORAGE_KEY, String(next));
      renderAiUsage({ ...usage, monthlyBudgetUsd: next });
      showToast(`Teto de moedas atualizado para $${next.toFixed(2)}.`);
    });
  }

  if (statsEl) {
    const totalTokens = Number(usage.totalInputTokens || 0) + Number(usage.totalOutputTokens || 0);
    statsEl.innerHTML = `
      <div class="admin-ai-stat">
        <span class="admin-ai-stat-label">Saldo Restante</span>
        <span class="admin-ai-stat-val">$${remainingUsd.toFixed(2)} <small style="font-size:0.72rem;color:var(--fg-muted);">(R$ ${remainingBrl})</small></span>
      </div>
      <div class="admin-ai-stat">
        <span class="admin-ai-stat-label">Gasto Acumulado</span>
        <span class="admin-ai-stat-val">$${spentUsd.toFixed(4)} <small style="font-size:0.72rem;color:var(--fg-muted);">(R$ ${spentBrl})</small></span>
      </div>
      <div class="admin-ai-stat">
        <span class="admin-ai-stat-label">Chamadas Gemini</span>
        <span class="admin-ai-stat-val">${Number(usage.totalRequests || 0)} <small style="font-size:0.72rem;color:var(--fg-muted);">(${escapeHtml(usage.model || "gemini")})</small></span>
      </div>
      <div class="admin-ai-stat">
        <span class="admin-ai-stat-label">Tokens Totais</span>
        <span class="admin-ai-stat-val">${totalTokens.toLocaleString("pt-BR")}</span>
      </div>`;
  }

  if (barEl) {
    barEl.style.width = `${pct}%`;
  }

  if (logEl) {
    const entries = Array.isArray(usage.entries) ? usage.entries : [];
    if (!entries.length) {
      logEl.textContent = "Nenhuma chamada registrada ainda — o consumo de cada leitura de ficha técnica aparecerá aqui automaticamente.";
    } else {
      logEl.innerHTML = entries
        .slice(0, 12)
        .map(
          (e) =>
            `<div style="padding:6px 0;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;gap:12px;">
              <span>${escapeHtml(e.date || "")} · ${escapeHtml(e.project || e.label || "Projeto")}</span>
              <span>${Number(e.tokens || 0).toLocaleString("pt-BR")} tok · $${Number(e.costUsd || 0).toFixed(4)}</span>
            </div>`
        )
        .join("");
    }
  }
}
