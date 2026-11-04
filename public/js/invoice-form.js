(function () {
  const tbody = document.getElementById("itemsTbody");
  const addRowBtn = document.getElementById("addRowBtn");
  const rowTemplate = document.getElementById("itemRowTemplate");
  const customerSelect = document.getElementById("customerSelect");
  const placeOfSupplyBadge = document.getElementById("placeOfSupplyBadge");
  const invoiceDiscountValue = document.getElementById("invoiceDiscountValue");
  const invoiceDiscountType = document.getElementById("invoiceDiscountType");
  const receivedInput = document.getElementById("receivedInput");
  const manualRoundOffValue = document.getElementById("manualRoundOffValue");
  const balanceDisplay = document.getElementById("balanceDisplay");
  const paymentStatusBadge = document.getElementById("paymentStatusBadge");
  const form = document.getElementById("invoiceForm");
  const showCgstSgstCols = document.querySelectorAll(".col-cgst-sgst");
  const showIgstCols = document.querySelectorAll(".col-igst");
  const stickyTotalDisplay = document.getElementById("stickyTotalDisplay");
  const itemCountDisplay = document.getElementById("itemCountDisplay");

  if (!tbody || !form) return;

  const businessState = (form.dataset.businessState || "").trim().toLowerCase();
  const isPurchase = form.dataset.side === "PURCHASE";
  const chargesAmount = document.getElementById("chargesAmount");
  const chargesTaxRate = document.getElementById("chargesTaxRate");
  let rowCounter = 0;
  let debounceTimer;

  function money(n) {
    return `₹${Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function addRow(prefill) {
    const idx = rowCounter++;
    const fragment = rowTemplate.content.cloneNode(true);
    const row = fragment.querySelector("tr");
    row.dataset.index = idx;
    row.querySelectorAll("[data-name]").forEach((el) => {
      el.name = `items[${idx}][${el.dataset.name}]`;
    });
    tbody.appendChild(row);
    renumberRows();
    wireRow(row);
    if (prefill) applyProductToRow(row, prefill);
    return row;
  }

  function renumberRows() {
    const rows = tbody.querySelectorAll("tr");
    rows.forEach((row, i) => {
      const numCell = row.querySelector(".row-number");
      if (numCell) numCell.textContent = i + 1;
    });
    if (itemCountDisplay) itemCountDisplay.textContent = `${rows.length} ${rows.length === 1 ? "item" : "items"}`;
  }

  function wireRow(row) {
    const nameInput = row.querySelector(".item-name-input");
    const qtyInput = row.querySelector(".qty-input");
    const priceInput = row.querySelector(".price-input");
    const discountInput = row.querySelector(".discount-input");
    const discountTypeSelect = row.querySelector(".discount-type-select");
    const removeBtn = row.querySelector(".remove-row-btn");
    const menu = row.querySelector(".autocomplete-menu");

    let acDebounce;
    nameInput.addEventListener("input", () => {
      row.querySelector(".product-id-input").value = "";
      clearTimeout(acDebounce);
      const q = nameInput.value.trim();
      if (q.length < 1) {
        menu.innerHTML = "";
        return;
      }
      acDebounce = setTimeout(async () => {
        try {
          const res = await fetch(`/api/products/search?q=${encodeURIComponent(q)}`);
          if (!res.ok) return;
          const data = await res.json();
          if (document.activeElement !== nameInput) return;
          renderAutocomplete(menu, row, data.results || []);
        } catch (err) {
          console.error("Product search failed", err);
        }
      }, 250);
    });

    nameInput.addEventListener("blur", () => {
      setTimeout(() => closeMenu(menu, nameInput), 150);
    });

    // Keyboard: ↑/↓ move through suggestions, Enter picks, Esc closes
    nameInput.addEventListener("keydown", (e) => {
      const items = Array.from(menu.querySelectorAll(".autocomplete-item[data-index]"));
      if (!items.length) return;
      let current = items.findIndex((el) => el.classList.contains("active"));
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        current = e.key === "ArrowDown" ? (current + 1) % items.length : (current - 1 + items.length) % items.length;
        items.forEach((el, i) => el.classList.toggle("active", i === current));
        items[current].scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && current >= 0) {
        e.preventDefault();
        e.stopPropagation();
        items[current].dispatchEvent(new MouseEvent("mousedown"));
      } else if (e.key === "Escape") {
        closeMenu(menu, nameInput);
      }
    });

    [qtyInput, priceInput, discountInput, discountTypeSelect].forEach((el) => {
      el.addEventListener("input", scheduleRecalc);
      el.addEventListener("change", scheduleRecalc);
    });

    removeBtn.addEventListener("click", () => {
      row.remove();
      renumberRows();
      scheduleRecalc();
    });
  }

  // The menu is position: fixed so the table's scroll container can't clip it
  // Opens below the input, or above it when there is not enough room below; kept inside the window
  function positionMenu(menu, input) {
    const rect = input.getBoundingClientRect();
    const width = Math.min(Math.max(rect.width, 300), window.innerWidth - 16);
    const below = window.innerHeight - rect.bottom - 12;
    const above = rect.top - 12;
    const openUp = below < 220 && above > below;
    menu.style.maxHeight = `${Math.max(140, Math.min(300, openUp ? above : below))}px`;
    menu.style.width = `${width}px`;
    menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
    if (openUp) {
      menu.style.top = "auto";
      menu.style.bottom = `${window.innerHeight - rect.top + 4}px`;
    } else {
      menu.style.bottom = "auto";
      menu.style.top = `${rect.bottom + 4}px`;
    }
  }

  function escapeHtml(text) {
    return String(text == null ? "" : text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function closeMenu(menu, input) {
    menu.innerHTML = "";
    if (input) input.setAttribute("aria-expanded", "false");
  }

  function renderAutocomplete(menu, row, results) {
    const input = row.querySelector(".item-name-input");
    positionMenu(menu, input);
    const typed = input.value.trim();
    const createOption = typed
      ? `<div class="autocomplete-item ac-create" data-index="${results.length}" data-create="1" role="option"><i class="icon-plus"></i> Create item “${escapeHtml(typed)}”</div>`
      : "";
    menu.innerHTML =
      (results.length === 0 ? `<div class="autocomplete-item text-muted">No matching items</div>` : "") +
      results
        .map((p, i) => {
          const price = isPurchase ? p.purchasePrice : p.salePrice;
          const stock = p.isService ? "Service" : `Stock ${Number(p.currentStock)}${p.unitName ? " " + escapeHtml(p.unitName) : ""}`;
          return `
      <div class="autocomplete-item${i === 0 ? " active" : ""}" data-id="${p.id}" data-index="${i}" role="option">
        <div class="d-flex justify-content-between gap-2"><span>${escapeHtml(p.name)}</span><span class="num">${money(price)}</span></div>
        <div class="ac-sub">${[p.itemCode, p.hsnCode ? "HSN " + p.hsnCode : "", stock].filter(Boolean).map(escapeHtml).join(" · ")}</div>
      </div>`;
        })
        .join("") +
      createOption;
    input.setAttribute("aria-expanded", "true");
    menu.querySelectorAll(".autocomplete-item[data-id]").forEach((item) => {
      item.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const product = results.find((p) => p.id === item.dataset.id);
        applyProductToRow(row, product);
        closeMenu(menu, input);
        row.querySelector(".qty-input").focus();
        row.querySelector(".qty-input").select();
      });
    });
    const create = menu.querySelector("[data-create]");
    if (create) {
      create.addEventListener("mousedown", (e) => {
        e.preventDefault();
        closeMenu(menu, input);
        openNewItemModal(row, typed);
      });
    }
  }

  function applyProductToRow(row, product) {
    row.querySelector(".item-name-input").value = product.name;
    row.querySelector(".product-id-input").value = product.id;
    row.querySelector(".hsn-input").value = product.hsnCode || "";
    row.querySelector(".unit-input").value = product.unitName || "";
    row.querySelector(".unit-display").textContent = product.unitName || "-";
    const price = isPurchase ? product.purchasePrice : product.salePrice;
    row.querySelector(".price-input").value = Number(price || 0).toFixed(2);
    row.querySelector(".price-type-input").value = (isPurchase ? product.purchasePriceType : product.priceType) || "EXCLUSIVE";
    row.querySelector(".gst-rate-input").value = product.gstRate || 0;
    row.querySelector(".gst-rate-cell-label").textContent = Number(product.gstRate || 0) === 0 ? 'Exempt' : `${product.gstRate || 0}%`;
    if (!isPurchase && product.defaultDiscount != null) {
      row.querySelector(".discount-input").value = Number(product.defaultDiscount).toFixed(2);
      row.querySelector(".discount-type-select").value = product.defaultDiscountType || "PERCENTAGE";
    }
    row.dataset.availableStock = product.currentStock;
    const hint = row.querySelector(".stock-hint");
    if (hint) {
      const stock = Number(product.currentStock);
      hint.textContent = product.isService ? "" : `In stock: ${stock}${product.unitName ? " " + product.unitName : ""}`;
      hint.classList.toggle("low", !product.isService && stock <= 0);
    }
    scheduleRecalc();
  }

  function updatePlaceOfSupply() {
    const opt = customerSelect.options[customerSelect.selectedIndex];
    const customerState = (opt?.dataset.state || "").trim().toLowerCase();
    const isIntra = customerState && customerState === businessState;
    if (!customerState) {
      placeOfSupplyBadge.textContent = isPurchase ? "Select a supplier" : "Select a customer";
      placeOfSupplyBadge.className = "badge text-bg-secondary";
      return;
    }
    if (isIntra) {
      placeOfSupplyBadge.textContent = "Intra-State (CGST + SGST)";
      placeOfSupplyBadge.className = "badge text-bg-primary";
      showCgstSgstCols.forEach((el) => el.classList.remove("d-none"));
      showIgstCols.forEach((el) => el.classList.add("d-none"));
    } else {
      placeOfSupplyBadge.textContent = "Inter-State (IGST)";
      placeOfSupplyBadge.className = "badge text-bg-warning text-dark";
      showCgstSgstCols.forEach((el) => el.classList.add("d-none"));
      showIgstCols.forEach((el) => el.classList.remove("d-none"));
    }
  }

  function collectPayload() {
    const opt = customerSelect.options[customerSelect.selectedIndex];
    const customerState = opt?.dataset.state || "";
    const items = Array.from(tbody.querySelectorAll("tr")).map((row) => ({
      productId: row.querySelector(".product-id-input").value || null,
      productName: row.querySelector(".item-name-input").value,
      hsn: row.querySelector(".hsn-input").value,
      unit: row.querySelector(".unit-input").value,
      quantity: Number(row.querySelector(".qty-input").value || 0),
      unitPrice: Number(row.querySelector(".price-input").value || 0),
      priceType: row.querySelector(".price-type-input").value,
      discountValue: Number(row.querySelector(".discount-input").value || 0),
      discountType: row.querySelector(".discount-type-select").value,
      gstRate: Number(row.querySelector(".gst-rate-input").value || 0),
    })).filter((i) => i.productName && i.quantity > 0);

    return {
      customerState,
      items,
      invoiceDiscount: {
        value: Number(invoiceDiscountValue.value || 0),
        type: invoiceDiscountType.value,
      },
      charges: {
        amount: Number((chargesAmount && chargesAmount.value) || 0),
        gstRate: Number((chargesTaxRate && chargesTaxRate.value) || 0),
      },
      manualRoundOff: document.getElementById('manualRoundOffValue') && document.getElementById('manualRoundOffValue').value !== "" ? Number(document.getElementById('manualRoundOffValue').value) : undefined,
    };
  }

  async function recalc() {
    updatePlaceOfSupply();
    const payload = collectPayload();
    if (payload.items.length === 0) {
      resetTotalsDisplay();
      return;
    }
    try {
      const res = await fetch("/api/invoices/calculate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data && data.error && window.showToast) window.showToast(data.error, "danger");
        return;
      }
      applyCalculation(data);
    } catch (err) {
      console.error("Calculation failed", err);
    }
  }

  function scheduleRecalc() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(recalc, 300);
  }

  function applyCalculation(data) {
    const rows = tbody.querySelectorAll("tr");
    data.lines.forEach((line, i) => {
      const row = rows[i];
      if (!row) return;
      row.querySelector(".taxable-cell").textContent = money(line.taxableValue);
      row.querySelector(".cgst-cell").textContent = money(line.cgst);
      row.querySelector(".sgst-cell").textContent = money(line.sgst);
      row.querySelector(".igst-cell").textContent = money(line.igst);
      row.querySelector(".total-cell").textContent = money(line.total);
    });

    document.getElementById("subtotalDisplay").textContent = money(data.totals.subtotal);
    document.getElementById("discountDisplay").textContent = money(data.totals.discount);
    const chargesDisplay = document.getElementById("chargesDisplay");
    if (chargesDisplay) chargesDisplay.textContent = money((data.totals.charges || 0) + (data.totals.chargesTax || 0));
    document.getElementById("taxableDisplay").textContent = money(data.totals.taxableAmount);
    document.getElementById("cgstDisplay").textContent = money(data.totals.cgst);
    document.getElementById("sgstDisplay").textContent = money(data.totals.sgst);
    document.getElementById("igstDisplay").textContent = money(data.totals.igst);
    document.getElementById("cessDisplay").textContent = money(data.totals.cess);
    document.getElementById("roundOffDisplay").textContent = money(data.totals.roundOff);
    document.getElementById("grandTotalDisplay").textContent = money(data.totals.total);
    if (stickyTotalDisplay) stickyTotalDisplay.textContent = money(data.totals.total);
    document.getElementById("grandTotalHidden").value = data.totals.total;

    updatePaymentStatus(data.totals.total);
  }

  function resetTotalsDisplay() {
    ["subtotalDisplay", "discountDisplay", "taxableDisplay", "cgstDisplay", "sgstDisplay", "igstDisplay", "cessDisplay", "roundOffDisplay", "grandTotalDisplay"].forEach(
      (id) => (document.getElementById(id).textContent = money(0))
    );
    if (stickyTotalDisplay) stickyTotalDisplay.textContent = money(0);
    updatePaymentStatus(0);
    tbody.querySelectorAll(".taxable-cell, .cgst-cell, .sgst-cell, .igst-cell, .total-cell").forEach((c) => (c.textContent = money(0)));
  }

  function updatePaymentStatus(total) {
    if (!receivedInput) return;
    const received = Number(receivedInput.value || 0);
    const balance = Math.max(total - received, 0);
    balanceDisplay.textContent = money(balance);
    const stickyBalance = document.getElementById("stickyBalanceDisplay");
    if (stickyBalance) stickyBalance.textContent = money(balance);

    if (received <= 0) {
      paymentStatusBadge.textContent = "Unpaid";
      paymentStatusBadge.className = "status-badge status-unpaid";
    } else if (received >= total && total > 0) {
      paymentStatusBadge.textContent = "Paid";
      paymentStatusBadge.className = "status-badge status-paid";
    } else {
      paymentStatusBadge.textContent = "Partly paid";
      paymentStatusBadge.className = "status-badge status-partial";
    }
  }

  addRowBtn.addEventListener("click", () => addRow().querySelector(".item-name-input").focus());

  // Enter moves to the next field in the row; on the last field of the last row it adds a new row.
  tbody.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.target.matches(".item-name-input[aria-expanded='true']")) return;
    const row = e.target.closest("tr");
    if (!row) return;
    e.preventDefault();
    const fields = Array.from(row.querySelectorAll("input:not([type=hidden]), select"));
    const next = fields[fields.indexOf(e.target) + 1];
    if (next) { next.focus(); if (next.select) next.select(); return; }
    const nextRow = row.nextElementSibling || addRow();
    nextRow.querySelector(".item-name-input").focus();
  });
  document.addEventListener("keydown", (e) => {
    if (e.altKey && !e.ctrlKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      addRow().querySelector(".item-name-input").focus();
    }
  });

  // "New item" dialog: saves the item and fills it into the row it was opened from (or a new row)
  const newItemModalEl = document.getElementById("newItemModal");
  const newItemForm = document.getElementById("newItemForm");
  let newItemTargetRow = null;
  function openNewItemModal(row, name) {
    if (!newItemModalEl || !window.bootstrap) return;
    newItemTargetRow = row || null;
    newItemForm.reset();
    newItemForm.elements.name.value = name || "";
    window.bootstrap.Modal.getOrCreateInstance(newItemModalEl).show();
  }
  if (newItemModalEl) {
    newItemModalEl.addEventListener("show.bs.modal", (e) => {
      // Opened from the "New item" button rather than from search: fill an empty row if there is one
      if (e.relatedTarget) {
        newItemForm.reset();
        newItemTargetRow = Array.from(tbody.querySelectorAll("tr")).find((r) => !r.querySelector(".item-name-input").value.trim()) || null;
      }
      document.getElementById("newItemErrors").classList.add("d-none");
    });
    newItemModalEl.addEventListener("shown.bs.modal", () => newItemForm.elements.name.focus());
    newItemForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!newItemForm.checkValidity()) { newItemForm.reportValidity(); return; }
      const saveBtn = document.getElementById("newItemSave");
      const errorsBox = document.getElementById("newItemErrors");
      saveBtn.disabled = true;
      try {
        const res = await fetch("/api/products", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(Object.fromEntries(new FormData(newItemForm))),
        });
        const body = await res.json();
        if (!res.ok) {
          errorsBox.innerHTML = "<ul class='mb-0'>" + (body.errors || [body.error || "Could not save the item"]).map((m) => `<li>${escapeHtml(m)}</li>`).join("") + "</ul>";
          errorsBox.classList.remove("d-none");
          return;
        }
        const row = newItemTargetRow && document.body.contains(newItemTargetRow) ? newItemTargetRow : addRow();
        applyProductToRow(row, body.product);
        // Bootstrap ignores hide() while the open animation is still running, so retry after it
        const instance = window.bootstrap.Modal.getInstance(newItemModalEl);
        instance.hide();
        setTimeout(() => { if (newItemModalEl.classList.contains("show")) instance.hide(); }, 400);
        if (window.showToast) window.showToast(`Item “${escapeHtml(body.product.name)}” saved.`);
        row.querySelector(".qty-input").focus();
      } catch (err) {
        errorsBox.textContent = "Network error — please try again.";
        errorsBox.classList.remove("d-none");
      } finally {
        saveBtn.disabled = false;
      }
    });
  }

  // A fixed menu would drift away from its input on scroll, so close it instead
  window.addEventListener(
    "scroll",
    (e) => {
      if (e.target instanceof Element && e.target.closest(".autocomplete-menu")) return;
      tbody.querySelectorAll(".autocomplete-menu").forEach((m) => (m.innerHTML = ""));
    },
    true
  );
  window.addEventListener("resize", () => tbody.querySelectorAll(".autocomplete-menu").forEach((m) => (m.innerHTML = "")));
  customerSelect.addEventListener("change", scheduleRecalc);

  // Section / Department suggestions for the chosen customer (used on earlier invoices)
  const departmentList = document.getElementById("departmentList");
  async function loadDepartments() {
    if (!departmentList) return;
    departmentList.innerHTML = "";
    if (!customerSelect.value) return;
    try {
      const res = await fetch(`/api/customers/${encodeURIComponent(customerSelect.value)}/departments`, { headers: { Accept: "application/json" } });
      if (!res.ok) return;
      const data = await res.json();
      (data.departments || []).forEach((d) => {
        const option = document.createElement("option");
        option.value = d;
        departmentList.appendChild(option);
      });
    } catch (err) {
      console.error("Could not load departments", err);
    }
  }
  customerSelect.addEventListener("change", loadDepartments);
  loadDepartments();
  invoiceDiscountValue.addEventListener("input", scheduleRecalc);
  invoiceDiscountType.addEventListener("change", scheduleRecalc);
  if (manualRoundOffValue) manualRoundOffValue.addEventListener("input", scheduleRecalc);
  if (chargesAmount) chargesAmount.addEventListener("input", scheduleRecalc);
  if (chargesTaxRate) chargesTaxRate.addEventListener("change", scheduleRecalc);
  if (receivedInput) {
    receivedInput.addEventListener("input", () => {
      const total = Number(document.getElementById("grandTotalHidden").value || 0);
      updatePaymentStatus(total);
    });
  }

  // Double-submit protection and the saving spinner come from app.js (plus the server-side clientToken).

  // Bootstrap with existing rows (edit mode) or one empty row (create mode)
  const existingRows = window.__invoiceExistingItems || [];
  if (existingRows.length > 0) {
    existingRows.forEach((item) => {
      const row = addRow();
      row.querySelector(".item-name-input").value = item.productName;
      row.querySelector(".product-id-input").value = item.productId || "";
      row.querySelector(".hsn-input").value = item.hsn || "";
      row.querySelector(".unit-input").value = item.unit || "";
      row.querySelector(".unit-display").textContent = item.unit || "-";
      row.querySelector(".qty-input").value = item.quantity;
      row.querySelector(".price-input").value = item.rate;
      row.querySelector(".price-type-input").value = item.priceType || "EXCLUSIVE";
      row.querySelector(".discount-input").value = item.discount;
      row.querySelector(".discount-type-select").value = item.discountType;
      row.querySelector(".gst-rate-input").value = item.taxRate;
      row.querySelector(".gst-rate-cell-label").textContent = Number(item.taxRate) === 0 ? 'Exempt' : `${item.taxRate}%`;
    });
  } else {
    addRow();
  }

  updatePlaceOfSupply();
  scheduleRecalc();
})();
