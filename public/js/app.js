/* Shared page behaviour. Everything is opt-in through data attributes so pages without them are unaffected. */
(function () {
  "use strict";
  var root = document.documentElement;
  var shell = document.getElementById("appShell");

  function store(key, value) {
    try {
      if (value === undefined) return sessionStorage.getItem(key);
      sessionStorage.setItem(key, value);
    } catch (e) { return null; }
  }

  /* ---------- Sidebar: desktop collapse (remembered) and mobile drawer ---------- */
  var toggle = document.getElementById("sidebarToggle");
  if (toggle) {
    toggle.addEventListener("click", function () {
      var collapsed = root.classList.toggle("sb-collapsed");
      toggle.setAttribute("aria-label", collapsed ? "Expand sidebar" : "Collapse sidebar");
      try { localStorage.setItem("sidebarCollapsed", collapsed ? "1" : "0"); } catch (e) {}
    });
  }
  var mobileBtn = document.getElementById("mobileMenuToggle");
  if (mobileBtn && shell) {
    mobileBtn.addEventListener("click", function () { shell.classList.toggle("mobile-open"); });
    shell.addEventListener("click", function (e) {
      // Tapping the dimmed area (the shell's ::after overlay) closes the drawer
      if (shell.classList.contains("mobile-open") && e.target === shell) shell.classList.remove("mobile-open");
    });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") shell.classList.remove("mobile-open"); });
  }

  /* ---------- Confirmation dialog for consequential actions ----------
     <form data-confirm="Delete this item?" data-confirm-label="Delete" [data-confirm-reason="reason"]>
     With data-confirm-reason, the dialog asks for a reason and puts it in that field of the form. */
  var modalEl = document.getElementById("confirmModal");
  var confirmModal = modalEl && window.bootstrap ? new bootstrap.Modal(modalEl) : null;
  var pending = null;
  function askConfirm(form, submitter) {
    if (!confirmModal) return window.confirm(form.dataset.confirm);
    pending = { form: form, submitter: submitter };
    document.getElementById("confirmModalTitle").textContent = form.dataset.confirmTitle || "Please confirm";
    document.getElementById("confirmModalMessage").textContent = form.dataset.confirm;
    var ok = document.getElementById("confirmModalOk");
    ok.textContent = form.dataset.confirmLabel || "Confirm";
    ok.className = "btn " + (form.dataset.confirmTone === "primary" ? "btn-primary" : "btn-danger");
    var reasonWrap = document.getElementById("confirmModalReasonWrap");
    var reason = document.getElementById("confirmModalReason");
    reasonWrap.classList.toggle("d-none", !form.dataset.confirmReason);
    reason.value = "";
    reason.classList.remove("is-invalid");
    confirmModal.show();
    return false;
  }
  if (modalEl) {
    modalEl.addEventListener("shown.bs.modal", function () {
      var reason = document.getElementById("confirmModalReason");
      (pending && pending.form.dataset.confirmReason ? reason : document.getElementById("confirmModalOk")).focus();
    });
    document.getElementById("confirmModalReason").addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); document.getElementById("confirmModalOk").click(); }
    });
    document.getElementById("confirmModalOk").addEventListener("click", function () {
      if (!pending) return;
      var form = pending.form;
      if (form.dataset.confirmReason) {
        var reason = document.getElementById("confirmModalReason");
        if (!reason.value.trim()) { reason.classList.add("is-invalid"); reason.focus(); return; }
        var field = form.querySelector('[name="' + form.dataset.confirmReason + '"]');
        if (!field) { field = document.createElement("input"); field.type = "hidden"; field.name = form.dataset.confirmReason; form.appendChild(field); }
        field.value = reason.value.trim();
      }
      form.dataset.confirmed = "1";
      var submitter = pending.submitter;
      pending = null;
      confirmModal.hide();
      if (form.requestSubmit) form.requestSubmit(submitter || undefined); else form.submit();
    });
  }

  /* ---------- Submit handling: confirm, keep the clicked button's value, show progress, block repeats ---------- */
  document.addEventListener("submit", function (e) {
    var form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.dataset.confirm && form.dataset.confirmed !== "1") {
      e.preventDefault();
      askConfirm(form, e.submitter);
      return;
    }
    delete form.dataset.confirmed;
    if ((form.method || "").toLowerCase() !== "post" || form.hasAttribute("data-no-loading")) return;
    if (form.dataset.submitting === "1") { e.preventDefault(); return; }
    form.dataset.submitting = "1";
    form.dataset.clean = "1";
    // Disable only after the browser has built the form data, so the clicked button's
    // name/value (e.g. after=print) is still sent exactly once
    setTimeout(function () {
      form.querySelectorAll('button[type="submit"], button:not([type])').forEach(function (b) {
        b.disabled = true;
        if (b === e.submitter || (!e.submitter && b.matches("[data-shortcut-save]"))) {
          b.dataset.label = b.innerHTML;
          b.innerHTML = '<span class="spinner-border" aria-hidden="true"></span> ' + (form.dataset.loadingLabel || "Saving…");
        }
      });
    }, 0);
  }, true);
  // Coming back with the browser's Back button restores the page from cache: re-enable it
  window.addEventListener("pageshow", function (e) {
    if (!e.persisted) return;
    document.querySelectorAll("form[data-submitting]").forEach(function (form) {
      delete form.dataset.submitting;
      form.querySelectorAll("button[disabled]").forEach(function (b) { b.disabled = false; if (b.dataset.label) b.innerHTML = b.dataset.label; });
    });
  });

  /* ---------- Warn before leaving a form with unsaved changes: <form data-dirty-guard> ---------- */
  var dirtyForms = Array.prototype.slice.call(document.querySelectorAll("form[data-dirty-guard]"));
  dirtyForms.forEach(function (form) {
    form.addEventListener("input", function () { form.dataset.dirty = "1"; });
    form.addEventListener("change", function () { form.dataset.dirty = "1"; });
  });
  window.addEventListener("beforeunload", function (e) {
    var dirty = dirtyForms.some(function (f) { return f.dataset.dirty === "1" && f.dataset.clean !== "1"; });
    if (dirty) { e.preventDefault(); e.returnValue = ""; }
  });

  /* ---------- Return to a list with its filters: lists mark themselves, back links ask for it ---------- */
  var listKey = document.body.querySelector("[data-list-key]");
  if (listKey) store("list:" + listKey.dataset.listKey, location.pathname + location.search);
  document.querySelectorAll("a[data-back-to]").forEach(function (a) {
    var saved = store("list:" + a.dataset.backTo);
    if (saved && saved.split("?")[0] === a.dataset.backTo) a.href = saved;
  });

  /* ---------- Sortable and paginated tables: <table data-sortable data-page-size="50"> + <th data-sort="text|num|date"> ---------- */
  function cellValue(row, index, type) {
    var cell = row.children[index];
    if (!cell) return "";
    var raw = cell.dataset.sortValue != null ? cell.dataset.sortValue : cell.textContent.trim();
    if (type === "num") { var n = parseFloat(String(raw).replace(/[^0-9.\-]/g, "")); return isNaN(n) ? -Infinity : n; }
    if (type === "date") { var t = Date.parse(raw); return isNaN(t) ? 0 : t; }
    return String(raw).toLowerCase();
  }
  document.querySelectorAll("table[data-sortable]").forEach(function (table) {
    var tbody = table.tBodies[0];
    if (!tbody) return;
    var rows = function () { return Array.prototype.filter.call(tbody.rows, function (r) { return !r.hasAttribute("data-static"); }); };
    var pageSize = parseInt(table.dataset.pageSize || "0", 10);
    var page = 1;
    var pager = null;

    function paginate() {
      if (!pageSize) return;
      var all = rows();
      var pages = Math.max(1, Math.ceil(all.length / pageSize));
      page = Math.min(page, pages);
      all.forEach(function (r, i) { r.hidden = i < (page - 1) * pageSize || i >= page * pageSize; });
      if (all.length <= pageSize) { if (pager) pager.hidden = true; return; }
      if (!pager) {
        pager = document.createElement("div");
        pager.className = "table-pager";
        var wrap = table.closest(".table-scroll") || table;
        wrap.parentNode.insertBefore(pager, wrap.nextSibling);
        pager.addEventListener("click", function (e) {
          var btn = e.target.closest("button[data-page]");
          if (!btn) return;
          page = parseInt(btn.dataset.page, 10);
          paginate();
          (table.closest(".table-scroll") || table).scrollTop = 0;
        });
      }
      pager.hidden = false;
      var from = (page - 1) * pageSize + 1, to = Math.min(page * pageSize, all.length);
      pager.innerHTML = "<span>Showing " + from + "–" + to + " of " + all.length + "</span>" +
        '<span class="d-flex gap-1">' +
        '<button type="button" class="btn btn-sm btn-outline-secondary" data-page="' + (page - 1) + '"' + (page === 1 ? " disabled" : "") + ">Previous</button>" +
        '<span class="px-2 align-self-center">Page ' + page + " of " + pages + "</span>" +
        '<button type="button" class="btn btn-sm btn-outline-secondary" data-page="' + (page + 1) + '"' + (page === pages ? " disabled" : "") + ">Next</button></span>";
    }

    table.querySelectorAll("th[data-sort]").forEach(function (th) {
      th.tabIndex = 0;
      th.setAttribute("role", "button");
      function sort() {
        var index = Array.prototype.indexOf.call(th.parentNode.children, th);
        var dir = th.getAttribute("aria-sort") === "ascending" ? "descending" : "ascending";
        table.querySelectorAll("th[data-sort]").forEach(function (o) { o.removeAttribute("aria-sort"); });
        th.setAttribute("aria-sort", dir);
        var type = th.dataset.sort;
        var sorted = rows().sort(function (a, b) {
          var x = cellValue(a, index, type), y = cellValue(b, index, type);
          return (x > y ? 1 : x < y ? -1 : 0) * (dir === "ascending" ? 1 : -1);
        });
        sorted.forEach(function (r) { tbody.appendChild(r); });
        page = 1;
        paginate();
      }
      th.addEventListener("click", sort);
      th.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); sort(); } });
    });
    paginate();
    table.addEventListener("rows:changed", function () { page = 1; paginate(); });
  });

  /* ---------- Image uploader with preview: <div class="uploader" data-uploader> ---------- */
  document.querySelectorAll("[data-uploader]").forEach(function (box) {
    var input = box.querySelector('input[type="file"]');
    var preview = box.querySelector(".uploader-preview");
    var name = box.querySelector(".uploader-name");
    var removeBtn = box.querySelector("[data-uploader-clear]");
    var original = preview.innerHTML;
    var originalName = name ? name.textContent : "";
    box.querySelector("[data-uploader-pick]").addEventListener("click", function () { input.click(); });
    input.addEventListener("change", function () {
      var file = input.files && input.files[0];
      if (!file) return;
      var url = URL.createObjectURL(file);
      preview.innerHTML = '<img alt="Selected image preview">';
      preview.querySelector("img").src = url;
      if (name) name.textContent = file.name + " · " + Math.max(1, Math.round(file.size / 1024)) + " KB";
      if (removeBtn) removeBtn.hidden = false;
    });
    if (removeBtn) {
      removeBtn.addEventListener("click", function () {
        input.value = "";
        preview.innerHTML = original;
        if (name) name.textContent = originalName;
        removeBtn.hidden = true;
      });
    }
  });

  /* ---------- Save & Print lands on the document with ?print=1 ---------- */
  if (/[?&]print=1\b/.test(location.search) && document.querySelector("[data-shortcut-print]")) {
    window.addEventListener("load", function () {
      setTimeout(function () { window.print(); }, 300);
      history.replaceState(null, "", location.pathname);
    });
  }

  /* ---------- Global shortcuts (not while typing) ---------- */
  document.addEventListener("keydown", function (e) {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    var key = e.key.toLowerCase();
    var target = { i: "/invoices/new", r: "/payments/new?direction=IN", p: "/purchases/new" }[key];
    if (target && document.querySelector(".sidebar")) { e.preventDefault(); location.href = target; }
  });
})();
