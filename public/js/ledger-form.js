/* Customer ledger entry form: item rows with catalog search, qty × price, totals.
   The rows are sent as one JSON field (itemsJson) so any number of rows parses reliably. */
(function () {
  "use strict";
  var form = document.getElementById("ledgerForm");
  if (!form) return;
  var tbody = document.querySelector("#lgItems tbody");
  var hidden = document.getElementById("itemsJson");
  var totalCell = document.getElementById("lgTotal");
  var menu = document.getElementById("lgMenu");
  var inr = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function num(v) {
    var n = parseFloat(v);
    return Number.isFinite(n) ? n : 0;
  }
  function taxHint(priceType) {
    if (priceType === "INCLUSIVE") return "incl. GST";
    if (priceType === "EXCLUSIVE") return "+ GST";
    return "";
  }

  function addRow(item, focus) {
    item = item || {};
    var tr = document.createElement("tr");
    tr.innerHTML =
      '<td class="text-muted row-no"></td>' +
      '<td><input type="text" class="form-control form-control-sm lg-name" placeholder="Search item by name or code" autocomplete="off" value="' + esc(item.productName) + '">' +
      '<input type="hidden" class="lg-id" value="' + esc(item.productId) + '"><div class="cell-sub lg-meta"></div></td>' +
      '<td><input type="number" class="form-control form-control-sm text-end lg-qty" min="0.01" step="any" inputmode="decimal" value="' + esc(item.quantity) + '"></td>' +
      '<td><input type="number" class="form-control form-control-sm text-end lg-price" min="0" step="0.01" inputmode="decimal" value="' + esc(item.price) + '"><div class="cell-sub text-end lg-tax"></div></td>' +
      '<td class="num fw-semibold lg-amount">₹0.00</td>' +
      '<td class="text-end"><button type="button" class="btn btn-sm btn-outline-danger btn-icon lg-remove" title="Remove item" aria-label="Remove item"><i class="icon-x"></i></button></td>';
    tbody.appendChild(tr);
    tr._priceType = item.priceType || "";
    tr._unit = item.unit || "";
    setMeta(tr);
    wire(tr);
    renumber();
    if (focus) tr.querySelector(".lg-name").focus();
    return tr;
  }

  function setMeta(tr) {
    var id = tr.querySelector(".lg-id").value;
    tr.querySelector(".lg-meta").textContent = id ? tr._unit || "" : tr.querySelector(".lg-name").value.trim() ? "Pick the item from the list" : "";
    tr.querySelector(".lg-meta").classList.toggle("text-danger", !id && !!tr.querySelector(".lg-name").value.trim());
    tr.querySelector(".lg-tax").textContent = id ? taxHint(tr._priceType) : "";
  }

  function renumber() {
    Array.prototype.forEach.call(tbody.rows, function (r, i) { r.querySelector(".row-no").textContent = i + 1; });
  }

  function recalc() {
    var total = 0;
    var items = [];
    Array.prototype.forEach.call(tbody.rows, function (tr) {
      var q = num(tr.querySelector(".lg-qty").value);
      var p = num(tr.querySelector(".lg-price").value);
      var amt = Math.round(q * p * 100) / 100;
      tr.querySelector(".lg-amount").textContent = "₹" + inr.format(amt);
      total += amt;
      var id = tr.querySelector(".lg-id").value;
      var name = tr.querySelector(".lg-name").value.trim();
      if (id || name || tr.querySelector(".lg-qty").value || tr.querySelector(".lg-price").value) {
        items.push({ productId: id, productName: name, unit: tr._unit, priceType: tr._priceType, quantity: tr.querySelector(".lg-qty").value, price: tr.querySelector(".lg-price").value });
      }
    });
    totalCell.textContent = "₹" + inr.format(total);
    hidden.value = JSON.stringify(items);
  }

  // ---- item search (same API as the invoice form) ----
  var activeRow = null;
  var results = [];
  var debounce;

  function positionMenu(input) {
    var r = input.getBoundingClientRect();
    var width = Math.min(Math.max(r.width, 320), window.innerWidth - 16);
    menu.style.width = width + "px";
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8)) + "px";
    var below = window.innerHeight - r.bottom;
    if (below < 220 && r.top > below) {
      menu.style.top = "";
      menu.style.bottom = window.innerHeight - r.top + 4 + "px";
    } else {
      menu.style.bottom = "";
      menu.style.top = r.bottom + 4 + "px";
    }
  }
  function closeMenu() {
    menu.innerHTML = "";
    results = [];
    activeRow = null;
  }
  function renderMenu(tr, list) {
    activeRow = tr;
    results = list;
    if (!list.length) {
      menu.innerHTML = '<div class="autocomplete-item text-muted" aria-disabled="true">No item found. Add it under Items first.</div>';
    } else {
      menu.innerHTML = list.map(function (p, i) {
        var sub = [p.itemCode, "₹" + inr.format(num(p.salePrice)) + " " + taxHint(p.priceType), p.isService ? "service" : "stock " + num(p.currentStock) + (p.unitName ? " " + p.unitName : "")].filter(Boolean).join(" · ");
        return '<div class="autocomplete-item" role="option" data-index="' + i + '"><div>' + esc(p.name) + '</div><div class="ac-sub">' + esc(sub) + "</div></div>";
      }).join("");
    }
    positionMenu(tr.querySelector(".lg-name"));
  }
  function pick(tr, p) {
    tr.querySelector(".lg-name").value = p.name;
    tr.querySelector(".lg-id").value = p.id;
    tr._priceType = p.priceType;
    tr._unit = p.unitName || "";
    var price = tr.querySelector(".lg-price");
    price.value = num(p.salePrice) ? String(num(p.salePrice)) : "";
    var qty = tr.querySelector(".lg-qty");
    if (!qty.value) qty.value = "1";
    setMeta(tr);
    closeMenu();
    recalc();
    qty.focus();
    qty.select();
  }

  menu.addEventListener("mousedown", function (e) {
    var el = e.target.closest(".autocomplete-item[data-index]");
    if (!el || !activeRow) return;
    e.preventDefault();
    pick(activeRow, results[Number(el.dataset.index)]);
  });

  function wire(tr) {
    var name = tr.querySelector(".lg-name");
    name.addEventListener("input", function () {
      tr.querySelector(".lg-id").value = "";
      tr._priceType = "";
      tr._unit = "";
      setMeta(tr);
      recalc();
      clearTimeout(debounce);
      var q = name.value.trim();
      if (!q) return closeMenu();
      debounce = setTimeout(function () {
        fetch("/api/products/search?q=" + encodeURIComponent(q), { credentials: "same-origin" })
          .then(function (r) { return r.ok ? r.json() : { results: [] }; })
          .then(function (data) { if (document.activeElement === name) renderMenu(tr, data.results || []); })
          .catch(function () {});
      }, 200);
    });
    name.addEventListener("blur", function () { setTimeout(function () { if (activeRow === tr) closeMenu(); setMeta(tr); }, 150); });
    name.addEventListener("keydown", function (e) {
      var items = Array.prototype.slice.call(menu.querySelectorAll(".autocomplete-item[data-index]"));
      if (!items.length || activeRow !== tr) return;
      var cur = items.findIndex(function (el) { return el.classList.contains("active"); });
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        cur = e.key === "ArrowDown" ? (cur + 1) % items.length : (cur - 1 + items.length) % items.length;
        items.forEach(function (el, i) { el.classList.toggle("active", i === cur); });
        items[cur].scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter") {
        e.preventDefault();
        pick(tr, results[cur >= 0 ? cur : 0]);
      } else if (e.key === "Escape") {
        closeMenu();
      }
    });
    [".lg-qty", ".lg-price"].forEach(function (sel) {
      tr.querySelector(sel).addEventListener("input", recalc);
    });
    // Enter in the price box of the last row starts a new row
    tr.querySelector(".lg-price").addEventListener("keydown", function (e) {
      if (e.key === "Enter" && tr === tbody.lastElementChild) {
        e.preventDefault();
        addRow({}, true);
        recalc();
      }
    });
    tr.querySelector(".lg-remove").addEventListener("click", function () {
      tr.remove();
      if (!tbody.rows.length) addRow({}, true);
      renumber();
      recalc();
    });
  }

  window.addEventListener("resize", closeMenu);
  document.querySelector(".main-content") && document.querySelector(".main-content").addEventListener("scroll", closeMenu, { passive: true });

  document.getElementById("lgAddRow").addEventListener("click", function () {
    addRow({}, true);
    recalc();
  });

  form.addEventListener("submit", function (e) {
    recalc();
    var rows = JSON.parse(hidden.value || "[]");
    var problem = null;
    if (!rows.length) problem = "Add at least one item.";
    rows.forEach(function (r) {
      if (problem) return;
      if (!r.productId) problem = 'Pick "' + (r.productName || "each item") + '" from the item list.';
      else if (!(num(r.quantity) > 0)) problem = 'Enter a quantity for "' + r.productName + '".';
      else if (r.price === "" || num(r.price) < 0) problem = 'Enter a price for "' + r.productName + '".';
    });
    if (problem) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (window.AppDialog) window.AppDialog.alert({ title: "Check the items", message: problem, tone: "warning" });
      else alert(problem);
    }
  }, true);

  var initial = window.LEDGER_ITEMS || [];
  if (initial.length) initial.forEach(function (it) { addRow(it, false); });
  else addRow({}, false);
  recalc();
  if (!initial.length) tbody.querySelector(".lg-name").focus();
})();
