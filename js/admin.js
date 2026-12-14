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
const DELETE_WORKFLOW_FILE = "delete-item.yml";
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
let draftsCdnRef = "main";

function resolveAdminMediaUrl(relPath, cacheBust = "") {
  if (!relPath) return "";
  if (/^https?:\/\//i.test(relPath)) return relPath;
  const clean = String(relPath).replace(/^\.?\//, "");
  if (clean.startsWith("admin/drafts/") || clean.startsWith("assets/videos/")) {
    return `https://cdn.jsdelivr.net/gh/${GH_REPO}@${draftsCdnRef}/${clean}`;
  }
  return `${relPath}${cacheBust}`;
}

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

  let loadedOk = false;

  // Fetch live HEAD SHA + raw index.json directly from GitHub so new Guides appear in 0s without waiting for Pages deploy
  try {
    const headers = { Accept: "application/vnd.github+json" };
    const storedToken = localStorage.getItem(GH_TOKEN_STORAGE_KEY);
    if (storedToken) headers.Authorization = `Bearer ${storedToken}`;
    const headRes = await fetch(`https://api.github.com/repos/${GH_REPO}/commits/main`, {
      headers,
      cache: "no-store"
    });
    if (headRes.ok) {
      const headData = await headRes.json();
      if (headData && headData.sha) {
        draftsCdnRef = String(headData.sha).slice(0, 12);
      }
    }
  } catch (_) {}

  const candidateUrls = [
    `https://raw.githubusercontent.com/${GH_REPO}/${draftsCdnRef}/admin/drafts/index.json`,
    `https://raw.githubusercontent.com/${GH_REPO}/main/admin/drafts/index.json?ts=${Date.now()}`,
    `admin/drafts/index.json?ts=${Date.now()}`
  ];

  for (const url of candidateUrls) {
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) continue;
      const payload = await res.json();
      if (payload && Array.isArray(payload.drafts)) {
        loadedDrafts = payload.drafts;
        loadedOk = true;
        break;
      }
    } catch (_) {}
  }

  if (!loadedOk) {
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
          <div class="admin-draft-actions" style="display:flex;gap:8px;margin-top:auto;">
            <button type="button" class="btn btn-primary btn-sm" data-open-draft="${escapeHtml(d.id)}" style="flex:1;">
              Abrir Guide
            </button>
            <button type="button" class="btn btn-danger-ghost btn-sm" data-delete-draft="${escapeHtml(d.id)}" data-delete-title="${escapeHtml(d.title || d.id)}" title="Remover Guide da fila">
              Excluir
            </button>
          </div>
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

  queueEl.querySelectorAll("[data-delete-draft]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteItemViaGitHub("draft", btn.dataset.deleteDraft, btn.dataset.deleteTitle, btn);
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
    hiddenSet: new Set(Array.isArray(merged.hiddenIds) ? merged.hiddenIds : []),
    hiddenHistory: [],
    showAllHiddenChips: false,
    hideMode: false,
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
            <button type="button" class="btn ${d.hideMode ? "btn-primary" : "btn-ghost"} btn-sm" id="guide-toggle-hide-mode" title="Atalho rápido: segure Alt (Option) + clique em qualquer take para ocultá-lo">
              ${d.hideMode ? "Ocultando Takes" : "Ocultar (Alt)"}
            </button>
          </div>
        </div>

        <div class="guide-groups-bar" id="guide-groups-bar"></div>
        <div class="guide-hidden-bar" id="guide-hidden-bar"></div>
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
          <button type="button" class="btn btn-danger-ghost btn-sm" id="ed-delete-item">Excluir</button>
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

function normalizeDraftGroups() {
  if (!activeDraftState) return;
  const hidden = activeDraftState.hiddenSet || new Set();
  const takeOrder = new Map(activeDraftState.takes.map((t, i) => [t.id, i]));
  activeDraftState.groups = (activeDraftState.groups || [])
    .map((g, i) => ({
      ...g,
      id: g.id || `seq-init-${i}-${Date.now()}`,
      takeIds: [...(g.takeIds || [])]
        .filter((tid) => takeOrder.has(tid) && !hidden.has(tid))
        .sort((a, b) => (takeOrder.get(a) ?? 0) - (takeOrder.get(b) ?? 0))
    }))
    .filter((g) => g.takeIds.length >= 2)
    .sort((a, b) => (takeOrder.get(a.takeIds[0]) ?? 0) - (takeOrder.get(b.takeIds[0]) ?? 0));

  activeDraftState.groups.forEach((g, idx) => {
    const num = String(idx + 1).padStart(2, "0");
    if (!g.label || /^SEQ\s+\d+$/i.test(g.label.trim())) {
      g.label = `SEQ ${num}`;
    }
  });
}

function renderGuideTakesPreservingScroll(anchorTakeId) {
  const gridEl = document.getElementById("guide-takes-grid");
  let prevTop = null;
  if (gridEl && anchorTakeId) {
    const prevEl =
      gridEl.querySelector(`[data-take-id="${CSS.escape(anchorTakeId)}"]`) ||
      Array.from(gridEl.querySelectorAll("[data-group-take-ids]")).find((el) =>
        (el.dataset.groupTakeIds || "").split(",").includes(anchorTakeId)
      );
    if (prevEl) {
      prevTop = prevEl.getBoundingClientRect().top;
    }
  }

  renderGuideTakes();

  if (gridEl && anchorTakeId && prevTop !== null) {
    const nextEl =
      gridEl.querySelector(`[data-take-id="${CSS.escape(anchorTakeId)}"]`) ||
      Array.from(gridEl.querySelectorAll("[data-group-take-ids]")).find((el) =>
        (el.dataset.groupTakeIds || "").split(",").includes(anchorTakeId)
      );
    if (nextEl) {
      const nextTop = nextEl.getBoundingClientRect().top;
      const delta = nextTop - prevTop;
      if (Math.abs(delta) > 2) {
        window.scrollBy({ top: delta, behavior: "instant" });
      }
    }
  }
}

function ungroupSequenceById(groupId) {
  if (!activeDraftState || !groupId) return;
  const idx = activeDraftState.groups.findIndex((g) => g.id === groupId);
  if (idx < 0) return;
  const removed = activeDraftState.groups[idx];
  const anchorId = removed && removed.takeIds && removed.takeIds[0];
  const removedLabel = (removed && removed.label) || "Sequência";
  activeDraftState.groups.splice(idx, 1);
  normalizeDraftGroups();
  renderGuideTakesPreservingScroll(anchorId);
  showToast(`${removedLabel} separada novamente em takes individuais.`);
}

function restoreHiddenTakes(takeIds) {
  if (!activeDraftState || !Array.isArray(takeIds) || !takeIds.length) return;
  const d = activeDraftState;
  takeIds.forEach((tid) => d.hiddenSet.delete(tid));
  d.hiddenHistory = (d.hiddenHistory || [])
    .map((batch) => batch.filter((tid) => d.hiddenSet.has(tid)))
    .filter((batch) => batch.length > 0);

  // Anchor scroll to nearest currently visible take so the page doesn't jump
  const gridEl = document.getElementById("guide-takes-grid");
  let anchorId = null;
  if (gridEl) {
    const firstVisibleCard = Array.from(gridEl.querySelectorAll("[data-take-id]")).find((c) => {
      const r = c.getBoundingClientRect();
      return r.bottom > 90;
    });
    if (firstVisibleCard) anchorId = firstVisibleCard.dataset.takeId;
  }
  renderGuideTakesPreservingScroll(anchorId || takeIds[0]);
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
  const ids = Array.from(new Set(rawIds)).sort((a, b) => (takeOrder.get(a) ?? 0) - (takeOrder.get(b) ?? 0));

  activeDraftState.groups.forEach((g) => {
    g.takeIds = g.takeIds.filter((tid) => !ids.includes(tid));
  });
  activeDraftState.groups = activeDraftState.groups.filter((g) => g.takeIds.length >= 2);
  const newGroup = { id: `seq-${Date.now()}`, label: "", takeIds: ids };
  activeDraftState.groups.push(newGroup);
  normalizeDraftGroups();
  ids.forEach((tid) => activeDraftState.selectedSet.delete(tid));
  activeDraftState.pendingGroupIds.clear();
  activeDraftState.groupMode = false;
  renderGuideTakesPreservingScroll(ids[0]);
  showToast(`${newGroup.label} unificada em 1 bloco (${ids.length} takes em sequência).`);
}

let _cmdReleaseBound = false;
function bindCmdGroupRelease() {
  if (_cmdReleaseBound) return;
  _cmdReleaseBound = true;
  const syncAltVisualCue = (altPressed) => {
    const gridEl = document.getElementById("guide-takes-grid");
    if (!gridEl || !activeDraftState) return;
    gridEl.classList.toggle("is-alt-hide-ready", Boolean(altPressed || activeDraftState.hideMode));
  };
  window.addEventListener("keydown", (e) => {
    if (e.key === "Alt") syncAltVisualCue(true);
  });
  window.addEventListener("blur", () => syncAltVisualCue(false));
  window.addEventListener("keyup", (e) => {
    if (e.key === "Alt") syncAltVisualCue(false);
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
  const hideModeBtn = document.getElementById("guide-toggle-hide-mode");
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
      activeDraftState.takes.forEach((t) => {
        if (!getGroupForTake(t.id) && !activeDraftState.hiddenSet.has(t.id)) {
          activeDraftState.selectedSet.add(t.id);
        }
      });
      refreshGuideTakesStateUI();
    });
  }
  if (clearAllBtn) {
    clearAllBtn.addEventListener("click", () => {
      const hadStructuralChanges = activeDraftState.groups.length > 0;
      activeDraftState.selectedSet.clear();
      activeDraftState.groups = [];
      activeDraftState.pendingGroupIds.clear();
      activeDraftState.groupMode = false;
      activeDraftState.hideMode = false;
      if (hadStructuralChanges) renderGuideTakes();
      else refreshGuideTakesStateUI();
    });
  }
  if (groupModeBtn) {
    groupModeBtn.addEventListener("click", () => {
      activeDraftState.groupMode = !activeDraftState.groupMode;
      if (activeDraftState.groupMode) activeDraftState.hideMode = false;
      if (!activeDraftState.groupMode) {
        activeDraftState.pendingGroupIds.clear();
      }
      refreshGuideTakesStateUI();
    });
  }
  if (hideModeBtn) {
    hideModeBtn.addEventListener("click", () => {
      activeDraftState.hideMode = !activeDraftState.hideMode;
      if (activeDraftState.hideMode) {
        activeDraftState.groupMode = false;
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
  const hiddenBar = document.getElementById("guide-hidden-bar");
  const groupModeBtn = document.getElementById("guide-toggle-group-mode");
  const commitGroupBtn = document.getElementById("guide-commit-group");
  const hideModeBtn = document.getElementById("guide-toggle-hide-mode");
  if (!activeDraftState) return;

  const d = activeDraftState;
  const hiddenCount = d.hiddenSet ? d.hiddenSet.size : 0;
  const groupedCount = d.groups.reduce((acc, g) => acc + g.takeIds.length, 0);
  const visibleBlocksCount = Math.max(0, d.takes.length - hiddenCount - groupedCount + d.groups.length);
  if (statsEl) {
    const blocksNote = d.groups.length > 0 || hiddenCount > 0 ? ` (${visibleBlocksCount} na grade)` : "";
    const hiddenNote = hiddenCount > 0 ? ` · ${hiddenCount} oculto${hiddenCount > 1 ? "s" : ""}` : "";
    statsEl.innerHTML = `${d.takes.length} takes${blocksNote} · ${d.selectedSet.size} sel. · ${d.groups.length} seq. (${groupedCount})${hiddenNote} <span class="guide-desktop-hint" style="opacity:0.6;">· ⌘/Ctrl agrupa · Alt oculta</span>`;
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

  if (hideModeBtn) {
    hideModeBtn.className = `btn ${d.hideMode ? "btn-primary" : "btn-ghost"} btn-sm`;
    hideModeBtn.textContent = d.hideMode ? "Ocultando Takes" : "Ocultar (Alt)";
  }

  if (gridEl) {
    gridEl.classList.toggle("is-alt-hide-ready", Boolean(d.hideMode));
  }

  if (groupsBar) {
    groupsBar.innerHTML = d.groups
      .map(
        (g) => `
      <span class="guide-group-chip">
        <span>${escapeHtml(g.label)} (${g.takeIds.length} takes)</span>
        <button type="button" data-ungroup-id="${escapeHtml(g.id)}" title="Desfazer sequência">×</button>
      </span>`
      )
      .join("");

    groupsBar.querySelectorAll("[data-ungroup-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        ungroupSequenceById(btn.dataset.ungroupId);
      });
    });
  }

  if (hiddenBar) {
    const hiddenTakes = d.takes.filter((t) => d.hiddenSet && d.hiddenSet.has(t.id));
    if (!hiddenTakes.length) {
      hiddenBar.innerHTML = "";
    } else {
      const MAX_COLLAPSED = 14;
      const visibleChips = d.showAllHiddenChips ? hiddenTakes : hiddenTakes.slice(0, MAX_COLLAPSED);
      const remainingCount = hiddenTakes.length - visibleChips.length;
      const lastBatch = d.hiddenHistory && d.hiddenHistory.length ? d.hiddenHistory[d.hiddenHistory.length - 1] : null;

      hiddenBar.innerHTML = `
        <span class="guide-hidden-label">Ocultos (${hiddenTakes.length}):</span>
        ${visibleChips
          .map(
            (t) => `
          <button type="button" class="guide-hidden-chip" data-restore-take="${escapeHtml(t.id)}" title="${escapeHtml(`${t.title || ""} · ${t.timecode || ""} — Clique para restaurar`)}">
            <span>#${escapeHtml(String(t.index || ""))}</span>
            <span class="guide-hidden-chip-x">×</span>
          </button>`
          )
          .join("")}
        ${
          remainingCount > 0
            ? `<button type="button" class="guide-hidden-action" id="guide-hidden-expand">+${remainingCount} ver todos</button>`
            : hiddenTakes.length > MAX_COLLAPSED && d.showAllHiddenChips
              ? `<button type="button" class="guide-hidden-action" id="guide-hidden-expand">Recolher</button>`
              : ""
        }
        ${
          lastBatch && lastBatch.length
            ? `<button type="button" class="guide-hidden-action" id="guide-hidden-undo-last" title="Restaurar último take ocultado">Desfazer último ↩</button>`
            : ""
        }
        ${
          hiddenTakes.length > 1
            ? `<button type="button" class="guide-hidden-action" id="guide-hidden-restore-all">Mostrar todos</button>`
            : ""
        }
      `;

      hiddenBar.querySelectorAll("[data-restore-take]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const tid = btn.dataset.restoreTake;
          const tk = d.takes.find((x) => x.id === tid);
          restoreHiddenTakes([tid]);
          showToast(`Take #${tk?.index || ""} restaurado na grade.`);
        });
      });

      const expandBtn = document.getElementById("guide-hidden-expand");
      if (expandBtn) {
        expandBtn.addEventListener("click", () => {
          d.showAllHiddenChips = !d.showAllHiddenChips;
          refreshGuideTakesStateUI();
        });
      }

      const undoLastBtn = document.getElementById("guide-hidden-undo-last");
      if (undoLastBtn) {
        undoLastBtn.addEventListener("click", () => {
          const batch = d.hiddenHistory.pop();
          if (batch && batch.length) {
            restoreHiddenTakes(batch);
            showToast("Último ocultamento desfeito.");
          }
        });
      }

      const restoreAllBtn = document.getElementById("guide-hidden-restore-all");
      if (restoreAllBtn) {
        restoreAllBtn.addEventListener("click", () => {
          const allIds = Array.from(d.hiddenSet);
          d.hiddenHistory = [];
          restoreHiddenTakes(allIds);
          showToast(`${allIds.length} takes restaurados na grade.`);
        });
      }
    }
  }

  if (!gridEl) return;
  gridEl.querySelectorAll("[data-take-id]").forEach((card) => {
    if (card.classList.contains("is-sequence-block")) {
      const grpIds = (card.dataset.groupTakeIds || "").split(",").filter(Boolean);
      const isPending = grpIds.length > 0 && grpIds.every((id) => d.pendingGroupIds.has(id));
      card.classList.toggle("is-group-pending", isPending);
      const titleEl = card.querySelector(".guide-seq-title");
      if (titleEl) {
        titleEl.textContent = card.dataset.seqLabel || "SEQ";
      }
      return;
    }
    const tid = card.dataset.takeId;
    const grp = getGroupForTake(tid);
    const isSelected = d.selectedSet.has(tid);
    const isPending = d.pendingGroupIds.has(tid);
    card.classList.toggle("is-selected", isSelected);
    card.classList.toggle("is-grouped", Boolean(grp));
    card.classList.toggle("is-group-pending", isPending);
  });
}

function formatSequenceTakeRange(seqTakes) {
  const nums = seqTakes.map((t) => Number(t.index)).filter((n) => Number.isFinite(n) && n > 0);
  if (nums.length === seqTakes.length && nums.length >= 2) {
    let contiguous = true;
    for (let i = 1; i < nums.length; i++) {
      if (nums[i] !== nums[i - 1] + 1) {
        contiguous = false;
        break;
      }
    }
    if (contiguous) {
      return `Takes #${nums[0]} → #${nums[nums.length - 1]}`;
    }
    if (nums.length <= 4) {
      return `Takes ${nums.map((n) => `#${n}`).join(" + ")}`;
    }
    return `Takes #${nums[0]} … #${nums[nums.length - 1]} (${nums.length})`;
  }
  return `${seqTakes.length} takes combinados`;
}

function renderGuideTakes() {
  const gridEl = document.getElementById("guide-takes-grid");
  if (!gridEl || !activeDraftState) return;

  const d = activeDraftState;
  normalizeDraftGroups();

  if (takeAutoplayObserver) {
    takeAutoplayObserver.disconnect();
    takeAutoplayObserver = null;
  }
  if (takeAutoplayCleanup) {
    takeAutoplayCleanup();
    takeAutoplayCleanup = null;
  }

  if (!d.takes.length) {
    refreshGuideTakesStateUI();
    gridEl.innerHTML = `<div class="admin-empty-box"><p style="color:var(--fg-muted);font-size:0.88rem;">Nenhum take carregado neste projeto ainda. Os campos da ficha técnica ao lado podem ser editados normalmente.</p></div>`;
    return;
  }

  const cacheBust = d.createdAt ? `?v=${encodeURIComponent(d.createdAt)}` : "";
  const takesById = new Map(d.takes.map((t) => [t.id, t]));
  const groupByTakeId = new Map();
  d.groups.forEach((g, gIdx) => {
    g.takeIds.forEach((tid) => groupByTakeId.set(tid, { group: g, groupIdx: gIdx }));
  });

  const renderedGroupIds = new Set();
  const displayBlocks = [];
  d.takes.forEach((take) => {
    if (d.hiddenSet && d.hiddenSet.has(take.id)) {
      return; // Hidden by user via Alt+click
    }
    const gEntry = groupByTakeId.get(take.id);
    if (!gEntry) {
      displayBlocks.push({ kind: "take", take });
      return;
    }
    if (renderedGroupIds.has(gEntry.group.id)) {
      return; // Collapsed into the unified Sequence Block!
    }
    renderedGroupIds.add(gEntry.group.id);
    const seqTakes = gEntry.group.takeIds.map((tid) => takesById.get(tid)).filter(Boolean);
    if (seqTakes.length >= 2) {
      displayBlocks.push({
        kind: "sequence",
        group: gEntry.group,
        takes: seqTakes
      });
    } else {
      displayBlocks.push({ kind: "take", take });
    }
  });

  gridEl.innerHTML = displayBlocks
    .map((item) => {
      if (item.kind === "sequence") {
        const { group, takes: seqTakes } = item;
        const firstTake = seqTakes[0];
        const ratioParts = String(firstTake.aspect || "16 / 9").match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
        const isVert = ratioParts && Number(ratioParts[1]) < Number(ratioParts[2]);
        const imgUrl = resolveAdminMediaUrl(firstTake.image, cacheBust);
        const videoUrls = seqTakes.map((t) => resolveAdminMediaUrl(t.video, cacheBust)).filter(Boolean);
        const grpIdsCsv = seqTakes.map((t) => t.id).join(",");
        const isPending = seqTakes.every((t) => d.pendingGroupIds.has(t.id));
        const segmentsHtml = seqTakes
          .map((_, sIdx) => `<span class="guide-seq-seg ${sIdx === 0 ? "is-active" : ""}" data-seg-idx="${sIdx}"></span>`)
          .join("");

        return `
        <article class="guide-take-card is-grouped is-sequence-block ${isVert ? "is-vertical" : ""} ${isPending ? "is-group-pending" : ""}" data-take-id="${escapeHtml(firstTake.id)}" data-group-id="${escapeHtml(group.id)}" data-group-take-ids="${escapeHtml(grpIdsCsv)}" data-seq-label="${escapeHtml(group.label)}" data-video-playlist="${escapeHtml(JSON.stringify(videoUrls))}">
          <div class="guide-take-media">
            <img src="${escapeHtml(imgUrl)}" alt="${escapeHtml(group.label)}" loading="lazy" />
            <div class="guide-take-badge-top">
              <span class="guide-seq-title">${escapeHtml(group.label)}</span>
              <button type="button" class="guide-seq-ungroup-btn" data-ungroup-card="${escapeHtml(group.id)}" title="Separar sequência" aria-label="Separar sequência">×</button>
            </div>
            <div class="guide-seq-segments">${segmentsHtml}</div>
          </div>
        </article>`;
      }

      const { take } = item;
      const isSelected = d.selectedSet.has(take.id);
      const isPending = d.pendingGroupIds.has(take.id);
      const ratioParts = String(take.aspect || "16 / 9").match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
      const isVert = ratioParts && Number(ratioParts[1]) < Number(ratioParts[2]);
      const imgUrl = resolveAdminMediaUrl(take.image, cacheBust);
      const vidUrl = resolveAdminMediaUrl(take.video, cacheBust);

      return `
        <article class="guide-take-card ${isVert ? "is-vertical" : ""} ${isSelected ? "is-selected" : ""} ${isPending ? "is-group-pending" : ""}" data-take-id="${escapeHtml(take.id)}" data-video-src="${escapeHtml(vidUrl)}">
          <div class="guide-take-media">
            <img src="${escapeHtml(imgUrl)}" alt="" loading="lazy" />
            <div class="guide-take-badge-top">
              <span class="guide-select-check" aria-hidden="true">✓</span>
            </div>
          </div>
        </article>`;
    })
    .join("");

  refreshGuideTakesStateUI();

  const cachedVideoCards = new Set();

  const unloadTakePreview = (card) => {
    const mediaEl = card.querySelector(".guide-take-media");
    const btn = card.querySelector("[data-preview-video]");
    cachedVideoCards.delete(card);
    if (card._seqPlayer) {
      card._seqPlayer.destroy();
      card._seqPlayer = null;
    }
    const vid = mediaEl && mediaEl.querySelector("video");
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
    if (card._seqPlayer) {
      card._seqPlayer.pause();
      if (btn) btn.textContent = "▶";
      return;
    }
    const vid = mediaEl && mediaEl.querySelector("video");
    if (vid && !vid.paused) {
      try {
        vid.pause();
      } catch (_) {}
    }
    if (btn) btn.textContent = "▶";
  };

  const isCardPreviewPlaying = (card) => {
    if (card._seqPlayer) return card._seqPlayer.isPlaying();
    const vid = card.querySelector(".guide-take-media video");
    return Boolean(vid && !vid.paused);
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
      if (!isCardPreviewPlaying(target)) {
        unloadTakePreview(target);
      }
    }
  };

  const startSequenceBlockPreview = (card, restartFromZero = false) => {
    const mediaEl = card.querySelector(".guide-take-media");
    const btn = card.querySelector("[data-preview-video]");
    if (!mediaEl) return;

    if (card._seqPlayer) {
      cachedVideoCards.add(card);
      if (restartFromZero) card._seqPlayer.restart();
      else card._seqPlayer.resume();
      if (btn) btn.textContent = "■";
      return;
    }

    let urls = [];
    let nums = [];
    try {
      urls = JSON.parse(card.dataset.videoPlaylist || "[]");
      nums = JSON.parse(card.dataset.takeNums || "[]");
    } catch (_) {}
    if (!urls.length) return;

    const stepPill = card.querySelector("[data-seq-step]");
    const segEls = Array.from(card.querySelectorAll(".guide-seq-seg"));
    const wrap = document.createElement("div");
    wrap.className = "guide-seq-player";

    const makeSlot = () => {
      const v = document.createElement("video");
      v.className = "guide-seq-video";
      v.preload = "auto";
      v.loop = urls.length === 1;
      v.muted = true;
      v.defaultMuted = true;
      v.playsInline = true;
      v.setAttribute("muted", "");
      v.setAttribute("playsinline", "");
      v.setAttribute("webkit-playsinline", "");
      if (urls.length === 1) v.setAttribute("loop", "");
      return v;
    };

    const slotA = makeSlot();
    const slotB = makeSlot();
    wrap.appendChild(slotA);
    wrap.appendChild(slotB);
    mediaEl.appendChild(wrap);

    let curIdx = 0;
    let activeSlot = slotA;
    let standbySlot = slotB;
    let paused = false;
    let destroyed = false;

    const updateStepUI = (idx) => {
      if (stepPill) {
        stepPill.textContent = `${idx + 1}/${urls.length}${nums[idx] ? ` · ${nums[idx]}` : ""}`;
      }
      segEls.forEach((el, sIdx) => {
        el.classList.toggle("is-active", sIdx === idx);
      });
    };

    const loadSlot = (slot, url) => {
      if (!url || destroyed) return;
      if (slot.dataset.loadedSrc === url) {
        try {
          slot.pause();
          slot.currentTime = 0;
        } catch (_) {}
        return;
      }
      slot.dataset.loadedSrc = url;
      slot.src = url;
      slot.load();
    };

    const advance = () => {
      if (destroyed || paused || urls.length <= 1) return;
      const nextIdx = (curIdx + 1) % urls.length;
      const nextUrl = urls[nextIdx];
      if (standbySlot.dataset.loadedSrc !== nextUrl) {
        loadSlot(standbySlot, nextUrl);
      } else {
        try {
          standbySlot.currentTime = 0;
        } catch (_) {}
      }

      standbySlot.classList.add("is-active");
      activeSlot.classList.remove("is-active");
      try {
        activeSlot.pause();
      } catch (_) {}

      const prevSlot = activeSlot;
      activeSlot = standbySlot;
      standbySlot = prevSlot;
      curIdx = nextIdx;
      updateStepUI(curIdx);

      const p = activeSlot.play();
      if (p && typeof p.catch === "function") p.catch(() => {});

      const preloadIdx = (curIdx + 1) % urls.length;
      loadSlot(standbySlot, urls[preloadIdx]);
    };

    [slotA, slotB].forEach((slot) => {
      slot.addEventListener("ended", () => {
        if (slot === activeSlot) advance();
      });
      slot.addEventListener("error", () => {
        if (slot === activeSlot && urls.length > 1) {
          setTimeout(advance, 120);
        }
      });
      slot.addEventListener("playing", () => {
        if (slot === activeSlot && btn) btn.textContent = "■";
      });
    });

    loadSlot(activeSlot, urls[0]);
    activeSlot.classList.add("is-active");
    if (urls.length > 1) {
      loadSlot(standbySlot, urls[1]);
    }
    updateStepUI(0);

    const playActive = () => {
      const p = activeSlot.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    };

    card._seqPlayer = {
      pause() {
        paused = true;
        try {
          activeSlot.pause();
          standbySlot.pause();
        } catch (_) {}
      },
      resume() {
        if (destroyed) return;
        paused = false;
        if (activeSlot.paused) playActive();
      },
      restart() {
        if (destroyed) return;
        paused = false;
        curIdx = 0;
        loadSlot(activeSlot, urls[0]);
        activeSlot.classList.add("is-active");
        standbySlot.classList.remove("is-active");
        if (urls.length > 1) loadSlot(standbySlot, urls[1]);
        updateStepUI(0);
        playActive();
      },
      isPlaying() {
        return !destroyed && !paused && !activeSlot.paused;
      },
      destroy() {
        destroyed = true;
        paused = true;
        [slotA, slotB].forEach((s) => {
          try {
            s.pause();
            s.removeAttribute("src");
            s.load();
          } catch (_) {}
        });
        wrap.remove();
      }
    };

    cachedVideoCards.add(card);
    playActive();
    evictExcessWarmCache();
  };

  const startTakeHoverPreview = (card) => {
    if (card.classList.contains("is-sequence-block")) {
      startSequenceBlockPreview(card, false);
      return;
    }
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

  gridEl.querySelectorAll("[data-ungroup-card]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      ungroupSequenceById(btn.dataset.ungroupCard);
    });
  });

  const surgicallyHideCard = (card, takeIdsToHide) => {
    if (!takeIdsToHide.length) return;
    takeIdsToHide.forEach((id) => {
      d.hiddenSet.add(id);
      d.selectedSet.delete(id);
      d.pendingGroupIds.delete(id);
    });
    d.hiddenHistory.push([...takeIdsToHide]);
    if (takeAutoplayObserver) {
      takeAutoplayObserver.unobserve(card);
    }
    unloadTakePreview(card);
    card.remove();
    normalizeDraftGroups();
    // Update seq-label attributes on any remaining sequence blocks after re-numbering
    const groupMap = new Map(d.groups.map((g) => [g.id, g]));
    gridEl.querySelectorAll(".is-sequence-block[data-group-id]").forEach((seqCard) => {
      const grp = groupMap.get(seqCard.dataset.groupId);
      if (grp) seqCard.dataset.seqLabel = grp.label;
    });
    refreshGuideTakesStateUI();
    window.dispatchEvent(new Event("scroll"));
  };

  gridEl.querySelectorAll("[data-take-id]").forEach((card) => {
    if (takeAutoplayObserver) {
      takeAutoplayObserver.observe(card);
      card.addEventListener("mouseenter", () => startTakeHoverPreview(card));
    } else {
      card.addEventListener("mouseenter", () => startTakeHoverPreview(card));
      card.addEventListener("mouseleave", () => pauseTakePreview(card));
    }
    card.addEventListener("click", (e) => {
      if (e.target.closest("[data-preview-video]") || e.target.closest("[data-ungroup-card]")) return;

      const isHideTrigger = e.altKey || d.hideMode;

      if (card.classList.contains("is-sequence-block")) {
        const grpIds = (card.dataset.groupTakeIds || "").split(",").filter(Boolean);
        if (isHideTrigger) {
          e.preventDefault();
          const gid = card.dataset.groupId;
          d.groups = d.groups.filter((g) => g.id !== gid);
          surgicallyHideCard(card, grpIds);
          return;
        }
        if (e.metaKey || e.ctrlKey || d.groupMode) {
          const allInPending = grpIds.length > 0 && grpIds.every((id) => d.pendingGroupIds.has(id));
          grpIds.forEach((id) => {
            if (allInPending) d.pendingGroupIds.delete(id);
            else d.pendingGroupIds.add(id);
          });
          refreshGuideTakesStateUI();
          return;
        }
        // Normal click on a Sequence Block restarts its live stitched preview from take 1
        startSequenceBlockPreview(card, true);
        return;
      }

      const tid = card.dataset.takeId;
      if (isHideTrigger) {
        e.preventDefault();
        surgicallyHideCard(card, [tid]);
        return;
      }
      if (e.metaKey || e.ctrlKey || d.groupMode) {
        if (d.pendingGroupIds.has(tid)) d.pendingGroupIds.delete(tid);
        else d.pendingGroupIds.add(tid);
        refreshGuideTakesStateUI();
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
      if (isCardPreviewPlaying(card)) {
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
  const deleteItemBtn = document.getElementById("ed-delete-item");
  const publishBtn = document.getElementById("ed-publish-site");

  if (deleteItemBtn) {
    deleteItemBtn.addEventListener("click", () => {
      if (!activeDraftState) return;
      const isDraft = loadedDrafts.some((d) => d.id === activeDraftState.id);
      deleteItemViaGitHub(isDraft ? "draft" : "project", activeDraftState.id, activeDraftState.title || activeDraftState.id, deleteItemBtn);
    });
  }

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
        hiddenIds: Array.from(activeDraftState.hiddenSet || []),
        selectedSet: undefined,
        hiddenSet: undefined,
        hiddenHistory: undefined,
        showAllHiddenChips: undefined,
        hideMode: undefined,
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

async function deleteItemViaGitHub(kind, itemId, itemTitle, triggerBtn) {
  const label = kind === "draft" ? "Guide" : "projeto publicado";
  const ok = window.confirm(
    `Tem certeza que deseja REMOVER o ${label} "${itemTitle}" (${itemId})?\n\nEssa ação apaga o item e os arquivos de vídeo/imagem dele do repositório e do site.`
  );
  if (!ok) return;

  let token = getStoredGhToken();
  if (!token) {
    token = promptForGitHubToken();
    if (!token) return;
  }

  const origText = triggerBtn ? triggerBtn.textContent : "";
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = "Removendo...";
  }

  try {
    const res = await fetch(
      `https://api.github.com/repos/${GH_REPO}/actions/workflows/${DELETE_WORKFLOW_FILE}/dispatches`,
      {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          ref: "main",
          inputs: { payload_json: JSON.stringify({ kind, id: itemId }) }
        })
      }
    );
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Erro GitHub (${res.status}): ${errText.slice(0, 120)}`);
    }

    localStorage.removeItem(STORAGE_KEY_PREFIX + itemId);
    if (kind === "draft") {
      loadedDrafts = loadedDrafts.filter((d) => d.id !== itemId);
      renderDraftsQueue();
    } else if (Array.isArray(window.AWA_PROJECTS)) {
      window.AWA_PROJECTS = window.AWA_PROJECTS.filter((p) => p.id !== itemId);
      if (Array.isArray(window.AWA_SHOTS)) {
        window.AWA_SHOTS = window.AWA_SHOTS.filter((s) => s.projectId !== itemId);
      }
      renderPublishedProjects();
    }

    if (activeDraftState && activeDraftState.id === itemId) {
      activeDraftState = null;
      const root = document.getElementById("guide-workspace-root");
      if (root) root.innerHTML = "";
    }

    showToast(`Remoção de "${itemTitle}" iniciada! O site atualiza em ~1 minuto.`);
  } catch (err) {
    showToast(err.message || "Falha ao remover item.");
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = origText;
    }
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
          loadDraftsQueue();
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
            <div style="display:flex;gap:8px;align-items:center;">
              <button type="button" class="btn btn-danger-ghost btn-sm" data-delete-project="${escapeHtml(p.id)}" data-delete-title="${escapeHtml(p.title)}">Excluir</button>
              <button type="button" class="btn btn-primary btn-sm" data-edit-project="${escapeHtml(p.id)}">Editar Ficha</button>
            </div>
          </div>
        </article>`;
    })
    .join("");

  listEl.querySelectorAll("[data-delete-project]").forEach((btn) => {
    btn.addEventListener("click", () => {
      deleteItemViaGitHub("project", btn.dataset.deleteProject, btn.dataset.deleteTitle, btn);
    });
  });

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
