// ==UserScript==
// @name         BluePatagon Timesheet - Auto Cargar Horas
// @namespace    https://bluepatagon.com/timesheet/
// @version      1.2.0
// @author       Eze Dos Ka
// @license      MIT
// @description  Agrega botones para cargar automáticamente las horas de hoy o completar días hábiles faltantes en BluePatagon Timetrack.
// @match        https://bluepatagon.com/timesheet*
// @icon         https://bluepatagon.com/timesheet/bluepatagon-logo-full.png
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // =========================================================================
  // Configuración por defecto (editable también desde el botón ⚙️ en la página)
  // =========================================================================
  const DEFAULT_CONFIG = {
    tipoDeHora: 'Horas Productivas',
    actividad: '',
    duracion: '8',
    cliente: '',
    orden: '',
    comentarios: '',
    etiqueta: '',
    feriadosExcluidos: '', // Fechas DD/MM/YYYY separadas por coma
  };

  const STORAGE_KEY = 'bp_timesheet_autofill_cfg_v1';
  const MAX_AUTO_WINDOW_DAYS = 31;
  const HOLIDAYS_API_BASE = 'https://api.argentinadatos.com/v1/feriados';
  const HOLIDAYS_CACHE_PREFIX = 'bp_timesheet_ar_holidays_v1_';
  const HOLIDAYS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

  const SELECTORS = {
    historial: '#historial-horas',
    headerHoras: '.header-horas',
    btnRegistrar: '#btn-registrar-hora',
    tablaWrapper: '.tabla-wrapper',
    tablaBody: '#tabla-horas tbody',
    tablaRows: '#tabla-horas tbody tr',
    modalCrear: '#modal-crear-hora',
    formCrear: '#form-crear-hora',
    tipoDeHora: '#crear-tipo-de-hora',
    actividad: '#crear-actividad',
    fecha: '#crear-fecha',
    duracion: '#crear-duracion',
    cliente: '#crear-cliente',
    orden: '#crear-orden',
    comentarios: '#crear-comentarios',
    etiqueta: '#crear-etiqueta',
    cancelarCreacion: '#cancelar-creacion',
    confirmarCreacion: '#confirmar-creacion',
    toastContainer: '#toast-container',
  };

  const IDS = {
    styles: 'bp-autofill-styles',
    bar: 'bp-autofill-bar',
    btnHoy: 'bp-btn-hoy',
    btnFaltantes: 'bp-btn-faltantes',
    btnConfig: 'bp-btn-config',
    statusWrap: 'bp-autofill-status',
    statusText: 'bp-autofill-status-text',
    btnStop: 'bp-autofill-btn-stop',
    dialogConfirm: 'bp-autofill-dialog-confirm',
    dialogMissing: 'bp-autofill-dialog-missing',
    dialogConfig: 'bp-autofill-dialog-config',
  };

  const WEEKDAY_NAMES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

  // Estado en memoria
  let isRunning = false;
  let cancelRequested = false;
  let observedTbody = null;
  let tbodyObserver = null;
  let statusHideTimer = null;
  let holidaysPrewarmed = false;
  const holidaysMemoryCache = new Map();
  const resolvedHolidaysByYear = new Map();

  // =========================================================================
  // Utilidades de configuración
  // =========================================================================
  function loadConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_CONFIG };
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_CONFIG };
      const merged = { ...DEFAULT_CONFIG };
      for (const key of Object.keys(DEFAULT_CONFIG)) {
        if (typeof parsed[key] === 'string') {
          merged[key] = parsed[key];
        }
      }
      return merged;
    } catch {
      return { ...DEFAULT_CONFIG };
    }
  }

  function saveConfig(cfg) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    } catch {
      // Ignorar si localStorage está bloqueado
    }
  }

  function resetConfig() {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignorar
    }
    return { ...DEFAULT_CONFIG };
  }

  function getExcludedDatesSet(cfg) {
    const set = new Set();
    const raw = (cfg.feriadosExcluidos || '').trim();
    if (!raw) return set;
    for (const part of raw.split(',')) {
      const parsed = parseDateDMY(part.trim());
      if (parsed) {
        set.add(formatDateKey(parsed));
      }
    }
    return set;
  }

  function formatDurationLabel(duracion) {
    const clean = String(duracion || '').trim();
    if (!clean) return '?h';
    if (clean.includes(':')) return `${clean} h`;
    return `${clean}h`;
  }

  function isConfigReady(cfg) {
    if (!cfg) return false;
    return [
      cfg.tipoDeHora,
      cfg.actividad,
      cfg.duracion,
      cfg.cliente,
      cfg.orden,
      cfg.comentarios,
    ].every((val) => String(val || '').trim().length > 0);
  }

  function buildSummaryLine(cfg) {
    if (!isConfigReady(cfg)) {
      return 'Configurá tus datos en ⚙️ antes de cargar horas';
    }
    const parts = [
      formatDurationLabel(cfg.duracion),
      cfg.actividad,
      cfg.cliente,
      cfg.orden,
      cfg.comentarios,
    ].map((s) => String(s || '').trim()).filter(Boolean);
    if (cfg.etiqueta && cfg.etiqueta.trim()) {
      parts.push(`[${cfg.etiqueta.trim()}]`);
    }
    return parts.join(' · ');
  }

  // =========================================================================
  // Utilidades de fecha (siempre hora local al mediodía para evitar bugs TZ)
  // =========================================================================
  function makeLocalDate(year, month1Based, day) {
    return new Date(year, month1Based - 1, day, 12, 0, 0, 0);
  }

  function getTodayLocal() {
    const now = new Date();
    return makeLocalDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatDateDMY(date) {
    return `${pad2(date.getDate())}/${pad2(date.getMonth() + 1)}/${date.getFullYear()}`;
  }

  function formatDateKey(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  function formatWeekdayLabel(date) {
    return `${WEEKDAY_NAMES[date.getDay()]} ${formatDateDMY(date)}`;
  }

  function parseDateDMY(str) {
    if (typeof str !== 'string') return null;
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(str.trim());
    if (!m) return null;
    const day = Number(m[1]);
    const month = Number(m[2]);
    const year = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const d = makeLocalDate(year, month, day);
    if (
      d.getFullYear() !== year ||
      d.getMonth() !== month - 1 ||
      d.getDate() !== day
    ) {
      return null;
    }
    return d;
  }

  function isWeekday(date) {
    const day = date.getDay();
    return day >= 1 && day <= 5;
  }

  function addDays(date, days) {
    return makeLocalDate(date.getFullYear(), date.getMonth() + 1, date.getDate() + days);
  }

  function isSameOrBefore(a, b) {
    return formatDateKey(a) <= formatDateKey(b);
  }

  function parseDateISO(isoStr) {
    if (typeof isoStr !== 'string') return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoStr.trim());
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const d = makeLocalDate(year, month, day);
    if (
      d.getFullYear() !== year ||
      d.getMonth() !== month - 1 ||
      d.getDate() !== day
    ) {
      return null;
    }
    return d;
  }

  // =========================================================================
  // API de Feriados de Argentina (ArgentinaDatos — gratis, CORS habilitado)
  // =========================================================================
  function normalizeHolidayItems(rawItems) {
    if (!Array.isArray(rawItems)) return [];
    const normalized = [];
    for (const item of rawItems) {
      if (!item || typeof item.fecha !== 'string') continue;
      const date = parseDateISO(item.fecha);
      if (!date) continue;
      normalized.push({
        key: formatDateKey(date),
        dmy: formatDateDMY(date),
        date,
        nombre: String(item.nombre || 'Feriado').trim(),
        tipo: String(item.tipo || '').trim(),
        isWeekday: isWeekday(date),
      });
    }
    normalized.sort((a, b) => a.key.localeCompare(b.key));
    return normalized;
  }

  function cacheResolvedHolidays(year, items) {
    const map = new Map();
    for (const h of items) {
      map.set(h.key, h);
    }
    resolvedHolidaysByYear.set(year, map);
  }

  function readLocalHolidaysCache(year) {
    try {
      const raw = localStorage.getItem(`${HOLIDAYS_CACHE_PREFIX}${year}`);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.fetchedAt !== 'number' || !Array.isArray(parsed.items)) {
        return null;
      }
      if (Date.now() - parsed.fetchedAt >= HOLIDAYS_CACHE_TTL_MS) {
        return null;
      }
      return parsed.items;
    } catch {
      return null;
    }
  }

  function writeLocalHolidaysCache(year, rawItems) {
    try {
      localStorage.setItem(
        `${HOLIDAYS_CACHE_PREFIX}${year}`,
        JSON.stringify({ fetchedAt: Date.now(), items: rawItems })
      );
    } catch {
      // Ignorar si localStorage está lleno o bloqueado
    }
  }

  function fetchArgentinaHolidays(year) {
    if (holidaysMemoryCache.has(year)) {
      return holidaysMemoryCache.get(year);
    }

    const promise = (async () => {
      const cachedRaw = readLocalHolidaysCache(year);
      if (cachedRaw) {
        const items = normalizeHolidayItems(cachedRaw);
        cacheResolvedHolidays(year, items);
        return items;
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 4500);
      try {
        const res = await fetch(`${HOLIDAYS_API_BASE}/${year}`, {
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const items = normalizeHolidayItems(data);
        if (Array.isArray(data) && items.length > 0) {
          writeLocalHolidaysCache(year, data);
        }
        cacheResolvedHolidays(year, items);
        return items;
      } catch {
        holidaysMemoryCache.delete(year);
        return [];
      } finally {
        clearTimeout(timeoutId);
      }
    })();

    holidaysMemoryCache.set(year, promise);
    return promise;
  }

  async function getHolidaysMapForYear(year) {
    const items = await fetchArgentinaHolidays(year);
    const map = new Map();
    for (const h of items) {
      map.set(h.key, h);
    }
    return map;
  }

  async function getNextArgentinaHoliday(today) {
    const todayKey = formatDateKey(today);
    const thisYear = await fetchArgentinaHolidays(today.getFullYear());
    const upcoming = thisYear.find((h) => h.key >= todayKey);
    if (upcoming) return upcoming;

    const nextYear = await fetchArgentinaHolidays(today.getFullYear() + 1);
    return nextYear.length > 0 ? nextYear[0] : null;
  }

  function getExcludedDatesFromRaw(raw) {
    const datesByKey = new Map();
    const parts = String(raw || '').split(',');
    for (const part of parts) {
      const parsed = parseDateDMY(part.trim());
      if (parsed) {
        datesByKey.set(formatDateKey(parsed), formatDateDMY(parsed));
      }
    }
    return datesByKey;
  }

  function writeExcludedDatesToInput(inputEl, datesByKey) {
    const sorted = Array.from(datesByKey.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, dmy]) => dmy);
    inputEl.value = sorted.join(', ');
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function toggleExcludedDateInInput(inputEl, dmy) {
    const parsed = parseDateDMY(dmy);
    if (!parsed) return;
    const key = formatDateKey(parsed);
    const map = getExcludedDatesFromRaw(inputEl.value);
    if (map.has(key)) map.delete(key);
    else map.set(key, formatDateDMY(parsed));
    writeExcludedDatesToInput(inputEl, map);
  }

  function mergeExcludedDatesInInput(inputEl, dmyList) {
    const map = getExcludedDatesFromRaw(inputEl.value);
    for (const dmy of dmyList) {
      const parsed = parseDateDMY(dmy);
      if (parsed) map.set(formatDateKey(parsed), formatDateDMY(parsed));
    }
    writeExcludedDatesToInput(inputEl, map);
  }

  // =========================================================================
  // Lectura dinámica de opciones desde los <select> reales del formulario
  // =========================================================================
  function readPageSelectOptions(selector) {
    const selectEl = document.querySelector(selector);
    if (!selectEl) return [];
    return Array.from(selectEl.options)
      .filter((opt) => opt.value !== '')
      .map((opt) => ({
        value: opt.value,
        text: opt.textContent.trim(),
      }));
  }

  function readOrdersForClientFromPage(clientTarget) {
    const modal = document.querySelector(SELECTORS.modalCrear);
    const pageCliente = document.querySelector(SELECTORS.cliente);
    const pageOrden = document.querySelector(SELECTORS.orden);
    if (!pageCliente || !pageOrden) return [];
    if (modal && modal.classList.contains('show')) return [];

    const prevClientVal = pageCliente.value;
    const prevOrdenVal = pageOrden.value;
    const match = findMatchingOption(pageCliente, clientTarget);
    if (!match) return [];

    let orders = [];
    try {
      pageCliente.value = match.value;
      pageCliente.dispatchEvent(new Event('change', { bubbles: true }));
      orders = Array.from(pageOrden.options)
        .filter((opt) => opt.value !== '')
        .map((opt) => ({
          value: opt.value,
          text: opt.textContent.trim(),
        }));
    } finally {
      pageCliente.value = prevClientVal;
      pageCliente.dispatchEvent(new Event('change', { bubbles: true }));
      if (Array.from(pageOrden.options).some((opt) => opt.value === prevOrdenVal)) {
        pageOrden.value = prevOrdenVal;
      }
    }
    return orders;
  }

  function populateSelectControl(selectEl, options, targetValue, emptyPlaceholder) {
    selectEl.replaceChildren();
    const target = String(targetValue || '').trim();

    if (!options || options.length === 0) {
      if (target) {
        selectEl.appendChild(el('option', { value: target, text: target }));
        selectEl.value = target;
      } else {
        selectEl.appendChild(
          el('option', { value: '', text: emptyPlaceholder || '-- Sin opciones --', disabled: true })
        );
        selectEl.value = '';
      }
      return;
    }

    if (!target) {
      selectEl.appendChild(
        el('option', { value: '', text: emptyPlaceholder || '-- Seleccionar --', disabled: true })
      );
    }

    for (const opt of options) {
      selectEl.appendChild(el('option', { value: opt.text, text: opt.text }));
    }

    if (!target) {
      selectEl.value = '';
      return;
    }

    const match = findMatchingOption(selectEl, target);
    if (match) {
      selectEl.value = match.value;
    } else {
      selectEl.appendChild(el('option', { value: target, text: target }));
      selectEl.value = target;
    }
  }

  // =========================================================================
  // Lectura de fechas existentes en #tabla-horas
  // =========================================================================
  function readTableDates() {
    const today = getTodayLocal();
    const todayKey = formatDateKey(today);
    const loggedSet = new Set();
    let latestLoggedUpToToday = null;
    let latestLoggedAny = null;

    const rows = document.querySelectorAll(SELECTORS.tablaRows);
    for (const row of rows) {
      const dateCell = row.querySelector('td:nth-child(2)');
      if (!dateCell) continue;
      const parsed = parseDateDMY(dateCell.textContent.trim());
      if (!parsed) continue;
      const key = formatDateKey(parsed);
      loggedSet.add(key);

      if (!latestLoggedAny || key > formatDateKey(latestLoggedAny)) {
        latestLoggedAny = parsed;
      }
      if (key <= todayKey && (!latestLoggedUpToToday || key > formatDateKey(latestLoggedUpToToday))) {
        latestLoggedUpToToday = parsed;
      }
    }

    return {
      today,
      todayKey,
      loggedSet,
      latestLoggedDate: latestLoggedUpToToday || latestLoggedAny,
      totalRows: rows.length,
    };
  }

  function getMissingWeekdaysSinceLast(tableInfo, excludedSet) {
    const { today, loggedSet, latestLoggedDate } = tableInfo;
    const result = [];
    let cursor;

    if (latestLoggedDate) {
      cursor = addDays(latestLoggedDate, 1);
      const minAllowed = addDays(today, -(MAX_AUTO_WINDOW_DAYS - 1));
      if (formatDateKey(cursor) < formatDateKey(minAllowed)) {
        cursor = minAllowed;
      }
    } else {
      cursor = makeLocalDate(today.getFullYear(), today.getMonth() + 1, 1);
    }

    while (isSameOrBefore(cursor, today)) {
      const key = formatDateKey(cursor);
      if (isWeekday(cursor) && !loggedSet.has(key) && !excludedSet.has(key)) {
        result.push(cursor);
      }
      cursor = addDays(cursor, 1);
    }

    return result;
  }

  function getMissingWeekdaysInCurrentMonth(tableInfo, excludedSet) {
    const { today, loggedSet } = tableInfo;
    const result = [];
    let cursor = makeLocalDate(today.getFullYear(), today.getMonth() + 1, 1);

    while (isSameOrBefore(cursor, today)) {
      const key = formatDateKey(cursor);
      if (isWeekday(cursor) && !loggedSet.has(key) && !excludedSet.has(key)) {
        result.push(cursor);
      }
      cursor = addDays(cursor, 1);
    }

    return result;
  }

  // =========================================================================
  // Utilidades DOM / Async
  // =========================================================================
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function waitForCondition(predicate, timeoutMs, intervalMs = 60) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        try {
          const val = predicate();
          if (val) {
            resolve(val);
            return;
          }
        } catch {
          // Continuar reintentando hasta timeout
        }
        if (Date.now() - start >= timeoutMs) {
          reject(new Error('Tiempo de espera agotado.'));
          return;
        }
        setTimeout(check, intervalMs);
      };
      check();
    });
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === 'text') {
        node.textContent = val;
      } else if (key === 'className') {
        node.className = val;
      } else if (key === 'dataset' && typeof val === 'object') {
        for (const [dk, dv] of Object.entries(val)) {
          node.dataset[dk] = String(dv);
        }
      } else if (key.startsWith('on') && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (val === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(val));
      }
    }
    for (const child of Array.isArray(children) ? children : [children]) {
      if (child === null || child === undefined || child === false) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function dispatchFieldEvents(node, includeBlur = false) {
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    if (includeBlur) {
      node.dispatchEvent(new Event('blur', { bubbles: true }));
    }
  }

  // =========================================================================
  // Motor de autocompletado y registro
  // =========================================================================
  function findMatchingOption(selectEl, target) {
    const needle = String(target || '').trim();
    if (!needle) return null;
    const needleLower = needle.toLowerCase();

    const options = Array.from(selectEl.options).filter((opt) => opt.value !== '');
    if (options.length === 0) return null;

    // 1. Coincidencia exacta por value
    let match = options.find((opt) => opt.value === needle);
    if (match) return match;

    // 2. Coincidencia exacta por texto (case-insensitive)
    match = options.find((opt) => opt.textContent.trim().toLowerCase() === needleLower);
    if (match) return match;

    // 3. Texto comienza con target (case-insensitive)
    match = options.find((opt) => opt.textContent.trim().toLowerCase().startsWith(needleLower));
    if (match) return match;

    // 4. Texto contiene target (case-insensitive)
    match = options.find((opt) => opt.textContent.trim().toLowerCase().includes(needleLower));
    return match || null;
  }

  function selectOption(selectEl, target, label) {
    const match = findMatchingOption(selectEl, target);
    if (!match) {
      throw new Error(`No se encontró la opción "${target}" en ${label}.`);
    }
    selectEl.value = match.value;
    dispatchFieldEvents(selectEl, false);
    return match;
  }

  function setDateField(fechaEl, dateObj) {
    const dmy = formatDateDMY(dateObj);
    if (fechaEl._flatpickr && typeof fechaEl._flatpickr.setDate === 'function') {
      fechaEl._flatpickr.setDate(dateObj, true);
      if (fechaEl.value !== dmy) {
        fechaEl._flatpickr.setDate(dmy, true, 'd/m/Y');
      }
      return;
    }

    // Fallback si Flatpickr no está adjunto
    const hadReadonly = fechaEl.hasAttribute('readonly');
    if (hadReadonly) fechaEl.removeAttribute('readonly');
    fechaEl.value = dmy;
    dispatchFieldEvents(fechaEl, true);
    if (hadReadonly) fechaEl.setAttribute('readonly', 'readonly');
  }

  function setInputValue(inputEl, val) {
    inputEl.value = val;
    dispatchFieldEvents(inputEl, true);
  }

  function getNewToastMessages(beforeCount) {
    const container = document.querySelector(SELECTORS.toastContainer);
    if (!container) return [];
    const items = Array.from(container.children);
    if (items.length <= beforeCount) return [];
    return items
      .slice(beforeCount)
      .map((node) => node.textContent.trim())
      .filter(Boolean);
  }

  function isErrorToastText(text) {
    return /error|inv[aá]lid|obligatori|fall[oó]|no se pudo|duplicad|ya existe/i.test(text);
  }

  async function registerSingleDay(dateObj, cfg) {
    const btnRegistrar = document.querySelector(SELECTORS.btnRegistrar);
    if (!btnRegistrar) {
      throw new Error('No se encontró el botón "Registrar Nueva Hora".');
    }

    const modal = document.querySelector(SELECTORS.modalCrear);
    if (!modal) {
      throw new Error('No se encontró el modal de registro.');
    }

    // Abrir modal si no está abierto
    if (!modal.classList.contains('show')) {
      btnRegistrar.click();
      await waitForCondition(() => modal.classList.contains('show'), 5000, 60);
    }

    // Esperar a que el handler de apertura termine de resetear/inicializar campos
    await sleep(100);

    const form = document.querySelector(SELECTORS.formCrear);
    const tipoEl = document.querySelector(SELECTORS.tipoDeHora);
    const actividadEl = document.querySelector(SELECTORS.actividad);
    const fechaEl = document.querySelector(SELECTORS.fecha);
    const duracionEl = document.querySelector(SELECTORS.duracion);
    const clienteEl = document.querySelector(SELECTORS.cliente);
    const ordenEl = document.querySelector(SELECTORS.orden);
    const comentariosEl = document.querySelector(SELECTORS.comentarios);
    const etiquetaEl = document.querySelector(SELECTORS.etiqueta);
    const confirmBtn = document.querySelector(SELECTORS.confirmarCreacion);

    if (
      !form || !tipoEl || !actividadEl || !fechaEl || !duracionEl ||
      !clienteEl || !ordenEl || !comentariosEl || !confirmBtn
    ) {
      throw new Error('Faltan campos esperados en el formulario de registro.');
    }

    // Completar campos
    selectOption(tipoEl, cfg.tipoDeHora, 'Tipo de Hora');
    selectOption(actividadEl, cfg.actividad, 'Actividad');
    setDateField(fechaEl, dateObj);
    setInputValue(duracionEl, cfg.duracion);
    selectOption(clienteEl, cfg.cliente, 'Cliente');

    // Esperar a que #crear-orden se habilite y contenga la orden buscada
    try {
      await waitForCondition(
        () => !ordenEl.disabled && Boolean(findMatchingOption(ordenEl, cfg.orden)),
        4000,
        50
      );
    } catch {
      throw new Error(
        `No se habilitó o no se encontró la orden "${cfg.orden}" para el cliente "${cfg.cliente}".`
      );
    }
    selectOption(ordenEl, cfg.orden, 'Código de Orden');

    setInputValue(comentariosEl, cfg.comentarios);
    if (etiquetaEl) {
      setInputValue(etiquetaEl, cfg.etiqueta || '');
    }

    // Validar formulario antes de enviar
    if (!form.checkValidity()) {
      form.reportValidity();
      throw new Error('El formulario tiene campos inválidos o incompletos. Revisá el modal.');
    }

    const beforeRows = document.querySelectorAll(SELECTORS.tablaRows).length;
    const toastContainer = document.querySelector(SELECTORS.toastContainer);
    const beforeToasts = toastContainer ? toastContainer.children.length : 0;

    // Enviar
    confirmBtn.click();

    // Esperar a que el modal se cierre (éxito) o aparezca error
    const submitStart = Date.now();
    await new Promise((resolve, reject) => {
      const poll = () => {
        if (!modal.classList.contains('show')) {
          resolve();
          return;
        }
        const elapsed = Date.now() - submitStart;
        if (elapsed >= 3000) {
          const newToasts = getNewToastMessages(beforeToasts);
          const errorMsg = newToasts.find((msg) => isErrorToastText(msg));
          if (errorMsg) {
            reject(new Error(`Error al registrar ${formatDateDMY(dateObj)}: ${errorMsg}`));
            return;
          }
        }
        if (elapsed >= 15000) {
          reject(new Error(`Timeout esperando confirmación para ${formatDateDMY(dateObj)}.`));
          return;
        }
        setTimeout(poll, 100);
      };
      poll();
    });

    // Esperar brevemente a que la tabla se actualice
    try {
      await waitForCondition(
        () => document.querySelectorAll(SELECTORS.tablaRows).length !== beforeRows,
        2000,
        80
      );
      await sleep(250);
    } catch {
      await sleep(400);
    }
  }

  async function registerDates(dates) {
    if (isRunning || !dates || dates.length === 0) return;

    const cfg = loadConfig();
    const sorted = [...dates].sort((a, b) => formatDateKey(a).localeCompare(formatDateKey(b)));

    isRunning = true;
    cancelRequested = false;
    setControlsBusy(true, sorted.length > 1);

    let completed = 0;
    let failedError = null;

    try {
      for (let i = 0; i < sorted.length; i++) {
        if (cancelRequested) break;
        const dateObj = sorted[i];
        const label = formatDateDMY(dateObj);
        showStatus(`Registrando ${i + 1}/${sorted.length} (${label})...`, 'loading');

        await registerSingleDay(dateObj, cfg);
        completed++;

        if (i < sorted.length - 1 && !cancelRequested) {
          await sleep(450);
        }
      }
    } catch (err) {
      failedError = err;
    } finally {
      isRunning = false;
      const wasCancelled = cancelRequested;
      cancelRequested = false;
      setControlsBusy(false, false);
      refreshBadges();

      if (failedError) {
        const prefix = completed > 0 ? `Se cargaron ${completed}/${sorted.length}. ` : '';
        showStatus(`${prefix}${failedError.message}`, 'error', 9000);
      } else if (wasCancelled) {
        showStatus(`Detenido. Se registraron ${completed}/${sorted.length} día(s).`, 'warn', 6000);
      } else if (completed === 1) {
        showStatus(`✓ Hora registrada (${formatDateDMY(sorted[0])})`, 'success', 4500);
      } else {
        showStatus(`✓ Se registraron ${completed} día(s)`, 'success', 5500);
      }
    }
  }

  // =========================================================================
  // Estado visual de la barra y botones
  // =========================================================================
  function setControlsBusy(busy, showStop) {
    const btnHoy = document.getElementById(IDS.btnHoy);
    const btnFaltantes = document.getElementById(IDS.btnFaltantes);
    const btnConfig = document.getElementById(IDS.btnConfig);
    const btnStop = document.getElementById(IDS.btnStop);

    if (btnHoy) btnHoy.disabled = busy;
    if (btnFaltantes) btnFaltantes.disabled = busy;
    if (btnConfig) btnConfig.disabled = busy;
    if (btnStop) {
      btnStop.hidden = !(busy && showStop);
      btnStop.disabled = false;
    }
  }

  function showStatus(text, tone = 'info', autoHideMs = 0) {
    const wrap = document.getElementById(IDS.statusWrap);
    const textEl = document.getElementById(IDS.statusText);
    if (!wrap || !textEl) return;

    if (statusHideTimer) {
      clearTimeout(statusHideTimer);
      statusHideTimer = null;
    }

    textEl.textContent = text;
    wrap.dataset.tone = tone;
    wrap.hidden = false;

    if (autoHideMs > 0 && !isRunning) {
      statusHideTimer = setTimeout(() => {
        if (!isRunning) {
          wrap.hidden = true;
        }
      }, autoHideMs);
    }
  }

  function refreshBadges() {
    const btnHoy = document.getElementById(IDS.btnHoy);
    const btnFaltantes = document.getElementById(IDS.btnFaltantes);
    if (!btnHoy || !btnFaltantes) return;

    const cfg = loadConfig();
    const excludedSet = getExcludedDatesSet(cfg);
    const tableInfo = readTableDates();
    const todayLogged = tableInfo.loggedSet.has(tableInfo.todayKey);
    const missing = getMissingWeekdaysSinceLast(tableInfo, excludedSet);

    // Botón Cargar Hoy
    btnHoy.replaceChildren();
    const durLabel = formatDurationLabel(cfg.duracion);
    if (todayLogged) {
      btnHoy.classList.add('bp-is-done');
      btnHoy.appendChild(document.createTextNode('✓ Hoy cargado'));
      btnHoy.title = `Ya hay una hora registrada el ${formatDateDMY(tableInfo.today)}. Hacé clic si querés agregar otra.`;
    } else {
      btnHoy.classList.remove('bp-is-done');
      btnHoy.appendChild(document.createTextNode(`⚡ Cargar Hoy (${durLabel})`));
      btnHoy.title = buildSummaryLine(cfg);
    }

    // Botón Completar Faltantes
    btnFaltantes.replaceChildren();
    btnFaltantes.appendChild(document.createTextNode('📅 Completar Faltantes'));
    if (missing.length > 0) {
      btnFaltantes.appendChild(
        el('span', { className: 'bp-autofill-badge', text: String(missing.length) })
      );
      btnFaltantes.title = `${missing.length} día(s) hábil(es) pendiente(s) desde el último registro.`;
    } else {
      btnFaltantes.title = 'Sin días pendientes desde el último registro. Clic para revisar el mes actual.';
    }
  }

  // =========================================================================
  // Diálogos nativos (<dialog>)
  // =========================================================================
  function closeAndRemoveDialog(dialog) {
    if (!dialog) return;
    if (dialog.open) dialog.close();
    dialog.remove();
  }

  function createBaseDialog(id, titleText, wide = false) {
    const existing = document.getElementById(id);
    if (existing) closeAndRemoveDialog(existing);

    const dialog = el('dialog', {
      id,
      className: `bp-autofill-dialog${wide ? ' bp-dialog-wide' : ''}`,
    });

    const header = el('div', { className: 'bp-dialog-header' }, [
      el('h3', { className: 'bp-dialog-title', text: titleText }),
    ]);

    const body = el('div', { className: 'bp-dialog-body' });
    const footer = el('div', { className: 'bp-dialog-footer' });

    dialog.appendChild(header);
    dialog.appendChild(body);
    dialog.appendChild(footer);

    // Light dismiss al hacer clic en el backdrop
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) {
        closeAndRemoveDialog(dialog);
      }
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
    });

    document.body.appendChild(dialog);
    return { dialog, body, footer };
  }

  function openConfirmDialog({ title, message, confirmLabel, onConfirm }) {
    const { dialog, body, footer } = createBaseDialog(IDS.dialogConfirm, title);

    body.appendChild(el('p', { className: 'bp-dialog-text', text: message }));

    const cfg = loadConfig();
    body.appendChild(
      el('div', { className: 'bp-summary-box', text: buildSummaryLine(cfg) })
    );

    const cancelBtn = el('button', {
      type: 'button',
      className: 'bp-btn bp-btn-secondary',
      text: 'Cancelar',
      onClick: () => closeAndRemoveDialog(dialog),
    });

    const confirmBtn = el('button', {
      type: 'button',
      className: 'bp-btn bp-btn-primary',
      text: confirmLabel || 'Confirmar',
      onClick: () => {
        closeAndRemoveDialog(dialog);
        onConfirm();
      },
    });

    footer.appendChild(cancelBtn);
    footer.appendChild(confirmBtn);
    dialog.showModal();
  }

  function openMissingDaysDialog() {
    const cfg = loadConfig();
    const excludedSet = getExcludedDatesSet(cfg);
    const tableInfo = readTableDates();
    const sinceLast = getMissingWeekdaysSinceLast(tableInfo, excludedSet);
    const currentMonth = getMissingWeekdaysInCurrentMonth(tableInfo, excludedSet);
    const sinceLastKeys = new Set(sinceLast.map((d) => formatDateKey(d)));

    let holidaysMap = resolvedHolidaysByYear.get(tableInfo.today.getFullYear()) || new Map();
    const userToggledKeys = new Set();

    const { dialog, body, footer } = createBaseDialog(
      IDS.dialogMissing,
      'Completar Días Hábiles Faltantes',
      true
    );

    const summaryEl = el('div', {
      className: 'bp-summary-box',
      text: `Se cargará: ${buildSummaryLine(cfg)}`,
    });
    body.appendChild(summaryEl);

    // Toggle para mostrar todo el mes actual (pre-activado si no hay faltantes recientes)
    let showAllMonth = sinceLast.length === 0 && currentMonth.length > 0;
    const selectedKeys = new Set(
      sinceLast
        .map((d) => formatDateKey(d))
        .filter((key) => !holidaysMap.has(key))
    );

    const toggleCheckbox = el('input', {
      type: 'checkbox',
      id: 'bp-toggle-month',
      checked: showAllMonth,
    });
    const toggleLabel = el('label', {
      className: 'bp-toggle-row',
      for: 'bp-toggle-month',
    }, [
      toggleCheckbox,
      el('span', { text: 'Mostrar días hábiles sin cargar del mes actual' }),
    ]);
    body.appendChild(toggleLabel);

    const quickRow = el('div', { className: 'bp-quick-row' });
    const countInfo = el('span', { className: 'bp-muted-text' });
    const quickLinks = el('div', { className: 'bp-quick-links' });
    const selectAllBtn = el('button', {
      type: 'button',
      className: 'bp-link-btn',
      text: 'Todos',
    });
    const selectNoneBtn = el('button', {
      type: 'button',
      className: 'bp-link-btn',
      text: 'Ninguno',
    });
    quickLinks.appendChild(selectAllBtn);
    quickLinks.appendChild(el('span', { className: 'bp-muted-text', text: '·' }));
    quickLinks.appendChild(selectNoneBtn);
    quickRow.appendChild(countInfo);
    quickRow.appendChild(quickLinks);
    body.appendChild(quickRow);

    const listEl = el('div', { className: 'bp-days-list' });
    body.appendChild(listEl);

    const cancelBtn = el('button', {
      type: 'button',
      className: 'bp-btn bp-btn-secondary',
      text: 'Cancelar',
      onClick: () => closeAndRemoveDialog(dialog),
    });

    const submitBtn = el('button', {
      type: 'button',
      className: 'bp-btn bp-btn-primary',
      text: 'Registrar (0 días)',
    });

    function getVisibleDates() {
      return showAllMonth ? currentMonth : sinceLast;
    }

    function updateSubmitState() {
      const visible = getVisibleDates();
      const chosen = visible.filter((d) => selectedKeys.has(formatDateKey(d)));
      const n = chosen.length;
      submitBtn.disabled = n === 0;
      submitBtn.textContent = n === 1 ? 'Registrar (1 día)' : `Registrar (${n} días)`;
      countInfo.textContent = visible.length === 0
        ? 'No hay días hábiles faltantes.'
        : `${n} de ${visible.length} seleccionado(s)`;
    }

    function renderList() {
      listEl.replaceChildren();
      const visible = getVisibleDates();
      if (visible.length === 0) {
        const emptyText = showAllMonth
          ? 'Todos los días hábiles del mes actual ya están cargados (o excluidos).'
          : 'No hay días hábiles faltantes desde tu último registro. Podés activar la opción de arriba para revisar el mes actual.';
        listEl.appendChild(el('div', { className: 'bp-empty-state', text: emptyText }));
        quickLinks.hidden = true;
        updateSubmitState();
        return;
      }

      quickLinks.hidden = false;
      for (const dateObj of visible) {
        const key = formatDateKey(dateObj);
        const holiday = holidaysMap.get(key) || null;
        const cb = el('input', {
          type: 'checkbox',
          checked: selectedKeys.has(key),
          onChange: () => {
            userToggledKeys.add(key);
            if (cb.checked) selectedKeys.add(key);
            else selectedKeys.delete(key);
            updateSubmitState();
          },
        });

        const tagsWrap = el('div', { className: 'bp-day-tags' });
        if (holiday) {
          tagsWrap.appendChild(
            el('span', {
              className: 'bp-day-tag bp-day-tag-holiday',
              text: `🇦🇷 Feriado: ${holiday.nombre}`,
              title: holiday.tipo ? `Tipo: ${holiday.tipo}` : 'Feriado nacional',
            })
          );
        }
        if (!sinceLastKeys.has(key)) {
          tagsWrap.appendChild(el('span', { className: 'bp-day-tag', text: 'Anterior' }));
        }

        const row = el('label', { className: `bp-day-item${holiday ? ' bp-day-holiday' : ''}` }, [
          cb,
          el('span', { className: 'bp-day-label', text: formatWeekdayLabel(dateObj) }),
          tagsWrap.childNodes.length > 0 ? tagsWrap : null,
        ]);
        listEl.appendChild(row);
      }

      updateSubmitState();
    }

    toggleCheckbox.addEventListener('change', () => {
      showAllMonth = toggleCheckbox.checked;
      renderList();
    });

    selectAllBtn.addEventListener('click', () => {
      for (const d of getVisibleDates()) {
        selectedKeys.add(formatDateKey(d));
      }
      renderList();
    });

    selectNoneBtn.addEventListener('click', () => {
      for (const d of getVisibleDates()) {
        selectedKeys.delete(formatDateKey(d));
      }
      renderList();
    });

    submitBtn.addEventListener('click', () => {
      const chosen = getVisibleDates().filter((d) => selectedKeys.has(formatDateKey(d)));
      if (chosen.length === 0) return;
      closeAndRemoveDialog(dialog);
      registerDates(chosen);
    });

    footer.appendChild(cancelBtn);
    footer.appendChild(submitBtn);

    renderList();
    dialog.showModal();

    // Si aún no estaban cargados los feriados del año, consultar en background y anotar la lista
    if (!resolvedHolidaysByYear.has(tableInfo.today.getFullYear())) {
      getHolidaysMapForYear(tableInfo.today.getFullYear()).then((map) => {
        if (!dialog.open || map.size === 0) return;
        holidaysMap = map;
        for (const key of Array.from(selectedKeys)) {
          if (holidaysMap.has(key) && !userToggledKeys.has(key)) {
            selectedKeys.delete(key);
          }
        }
        renderList();
      });
    }
  }

  function openConfigDialog(noticeMessage = '') {
    const cfg = loadConfig();
    const { dialog, body, footer } = createBaseDialog(
      IDS.dialogConfig,
      'Configuración de Autocarga',
      true
    );

    if (typeof noticeMessage === 'string' && noticeMessage.trim()) {
      body.appendChild(
        el('div', { className: 'bp-summary-box', text: noticeMessage.trim() })
      );
    }

    const form = el('form', { className: 'bp-config-form', id: 'bp-config-form' });
    const fields = [
      { key: 'tipoDeHora', label: 'Tipo de Hora', required: true, kind: 'select' },
      { key: 'actividad', label: 'Actividad', required: true, kind: 'select' },
      { key: 'duracion', label: 'Duración', required: true, placeholder: '8 o 8:00', kind: 'text' },
      { key: 'cliente', label: 'Cliente', required: true, kind: 'select' },
      { key: 'orden', label: 'Código de Orden', required: true, kind: 'select' },
      { key: 'comentarios', label: 'Comentarios', required: true, placeholder: 'Descripción de la tarea realizada', kind: 'textarea' },
      { key: 'etiqueta', label: 'Etiqueta (opcional)', required: false, placeholder: '', kind: 'text' },
      {
        key: 'feriadosExcluidos',
        label: 'Feriados / días excluidos (DD/MM/YYYY separados por coma)',
        required: false,
        placeholder: '08/12/2026, 25/12/2026',
        kind: 'text',
      },
    ];

    const inputs = {};
    for (const f of fields) {
      const id = `bp-cfg-${f.key}`;
      let control;
      if (f.kind === 'select') {
        control = el('select', {
          id,
          className: 'bp-input bp-select',
          required: f.required,
        });
      } else if (f.kind === 'textarea') {
        control = el('textarea', {
          id,
          className: 'bp-input bp-textarea',
          rows: 2,
          maxlength: 255,
          required: f.required,
          placeholder: f.placeholder,
        });
        control.value = cfg[f.key] || '';
      } else {
        control = el('input', {
          id,
          type: 'text',
          className: 'bp-input',
          required: f.required,
          placeholder: f.placeholder,
        });
        control.value = cfg[f.key] || '';
      }
      inputs[f.key] = control;

      const wrap = el('div', { className: 'bp-field' }, [
        el('label', { className: 'bp-field-label', for: id, text: f.label }),
        control,
      ]);
      form.appendChild(wrap);
    }

    // Poblar <select> desde los controles reales del formulario del sitio
    function refreshOrderSelect(targetOrder) {
      const selectedClient = inputs.cliente.value;
      const orderOpts = selectedClient ? readOrdersForClientFromPage(selectedClient) : [];
      const resolvedTarget = targetOrder || (orderOpts.length === 1 ? orderOpts[0].text : '');
      populateSelectControl(
        inputs.orden,
        orderOpts,
        resolvedTarget,
        selectedClient ? '-- Seleccionar orden --' : '-- Primero elegí un cliente --'
      );
    }

    function populateAllConfigSelects(sourceCfg) {
      populateSelectControl(
        inputs.tipoDeHora,
        readPageSelectOptions(SELECTORS.tipoDeHora),
        sourceCfg.tipoDeHora,
        '-- Seleccionar tipo de hora --'
      );
      populateSelectControl(
        inputs.actividad,
        readPageSelectOptions(SELECTORS.actividad),
        sourceCfg.actividad,
        '-- Seleccionar actividad --'
      );
      populateSelectControl(
        inputs.cliente,
        readPageSelectOptions(SELECTORS.cliente),
        sourceCfg.cliente,
        '-- Seleccionar cliente --'
      );
      refreshOrderSelect(sourceCfg.orden);
    }

    populateAllConfigSelects(cfg);

    inputs.cliente.addEventListener('change', () => {
      refreshOrderSelect('');
    });

    // Caja de sugerencias de feriados de Argentina (API ArgentinaDatos)
    const feriadosInput = inputs.feriadosExcluidos;
    const addMonthBtn = el('button', {
      type: 'button',
      className: 'bp-link-btn',
      text: '+ Feriados hábiles del mes',
      disabled: true,
    });
    const holidaysStatus = el('div', {
      className: 'bp-holidays-status',
      text: 'Consultando API de feriados...',
    });
    const holidaysChipsWrap = el('div', { className: 'bp-holiday-chips' });

    const holidaysBox = el('div', { className: 'bp-holidays-box' }, [
      el('div', { className: 'bp-holidays-header' }, [
        el('span', { className: 'bp-holidays-title', text: '🇦🇷 Sugerencias de feriados (Argentina)' }),
        addMonthBtn,
      ]),
      holidaysStatus,
      holidaysChipsWrap,
    ]);
    form.appendChild(holidaysBox);

    const renderedChips = [];
    let currentMonthWeekdayHolidayDMYs = [];

    function syncHolidayChipsActiveState() {
      const excluded = getExcludedDatesFromRaw(feriadosInput.value);
      for (const chipInfo of renderedChips) {
        const active = excluded.has(chipInfo.key);
        chipInfo.btn.classList.toggle('bp-chip-active', active);
        chipInfo.btn.textContent = `${active ? '✓' : '+'} ${chipInfo.label}`;
      }
    }

    feriadosInput.addEventListener('input', syncHolidayChipsActiveState);

    addMonthBtn.addEventListener('click', () => {
      if (currentMonthWeekdayHolidayDMYs.length === 0) return;
      mergeExcludedDatesInInput(feriadosInput, currentMonthWeekdayHolidayDMYs);
    });

    (async () => {
      const today = getTodayLocal();
      const todayKey = formatDateKey(today);
      const in60DaysKey = formatDateKey(addDays(today, 60));

      const [yearHolidays, nextHoliday] = await Promise.all([
        fetchArgentinaHolidays(today.getFullYear()),
        getNextArgentinaHoliday(today),
      ]);

      if (!dialog.open) return;

      if (yearHolidays.length === 0 && !nextHoliday) {
        holidaysStatus.textContent = 'No se pudieron cargar las sugerencias de feriados (podés ingresarlos manualmente).';
        addMonthBtn.hidden = true;
        return;
      }

      const monthHolidays = yearHolidays.filter(
        (h) =>
          h.isWeekday &&
          h.date.getFullYear() === today.getFullYear() &&
          h.date.getMonth() === today.getMonth()
      );
      currentMonthWeekdayHolidayDMYs = monthHolidays.map((h) => h.dmy);
      addMonthBtn.disabled = currentMonthWeekdayHolidayDMYs.length === 0;
      addMonthBtn.hidden = currentMonthWeekdayHolidayDMYs.length === 0;

      const upcomingCandidates = monthHolidays.length > 0
        ? monthHolidays
        : yearHolidays.filter((h) => h.isWeekday && h.key >= todayKey && h.key <= in60DaysKey);

      holidaysStatus.textContent = monthHolidays.length > 0
        ? 'Feriados hábiles del mes actual (clic para agregar o quitar):'
        : 'Sin feriados hábiles restantes este mes. Próximos 60 días:';
      if (upcomingCandidates.length === 0) {
        holidaysStatus.textContent = nextHoliday
          ? 'Próximo feriado nacional (clic para agregar o quitar):'
          : 'Sin feriados próximos encontrados.';
      }

      holidaysChipsWrap.replaceChildren();
      renderedChips.length = 0;

      const addedKeys = new Set();
      function addChip(holiday, isNext = false) {
        if (!holiday || addedKeys.has(holiday.key)) return;
        addedKeys.add(holiday.key);
        const shortDM = `${pad2(holiday.date.getDate())}/${pad2(holiday.date.getMonth() + 1)}`;
        const label = isNext
          ? `Próximo: ${formatWeekdayLabel(holiday.date)} — ${holiday.nombre}`
          : `${shortDM} · ${holiday.nombre}`;
        const btn = el('button', {
          type: 'button',
          className: `bp-holiday-chip${isNext ? ' bp-holiday-chip-next' : ''}`,
          title: holiday.tipo ? `${holiday.dmy} (${holiday.tipo})` : holiday.dmy,
          onClick: () => toggleExcludedDateInInput(feriadosInput, holiday.dmy),
        });
        renderedChips.push({ key: holiday.key, btn, label });
        holidaysChipsWrap.appendChild(btn);
      }

      if (nextHoliday) {
        addChip(nextHoliday, true);
      }
      for (const h of upcomingCandidates) {
        addChip(h, false);
      }

      syncHolidayChipsActiveState();
    })();

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!form.checkValidity()) {
        form.reportValidity();
        return;
      }
      const nextCfg = {};
      for (const f of fields) {
        nextCfg[f.key] = inputs[f.key].value.trim();
      }
      saveConfig(nextCfg);
      refreshBadges();
      closeAndRemoveDialog(dialog);
      showStatus('✓ Configuración guardada', 'success', 3000);
    });

    body.appendChild(form);

    const resetBtn = el('button', {
      type: 'button',
      className: 'bp-btn bp-btn-ghost bp-mr-auto',
      text: 'Restaurar defaults',
      onClick: () => {
        const defaults = resetConfig();
        populateAllConfigSelects(defaults);
        for (const f of fields) {
          if (f.kind !== 'select') {
            inputs[f.key].value = defaults[f.key] || '';
          }
        }
        syncHolidayChipsActiveState();
        refreshBadges();
      },
    });

    const cancelBtn = el('button', {
      type: 'button',
      className: 'bp-btn bp-btn-secondary',
      text: 'Cancelar',
      onClick: () => closeAndRemoveDialog(dialog),
    });

    const saveBtn = el('button', {
      type: 'submit',
      form: 'bp-config-form',
      className: 'bp-btn bp-btn-primary',
      text: 'Guardar',
    });

    footer.appendChild(resetBtn);
    footer.appendChild(cancelBtn);
    footer.appendChild(saveBtn);

    dialog.showModal();
  }

  // =========================================================================
  // Manejadores de los botones principales
  // =========================================================================
  async function handleClickHoy() {
    if (isRunning) return;
    const cfg = loadConfig();
    if (!isConfigReady(cfg)) {
      openConfigDialog('Completá y guardá tu configuración inicial antes de registrar horas.');
      return;
    }
    const tableInfo = readTableDates();
    const today = tableInfo.today;
    const todayDMY = formatDateDMY(today);

    if (tableInfo.loggedSet.has(tableInfo.todayKey)) {
      openConfirmDialog({
        title: 'Hoy ya tiene horas cargadas',
        message: `Ya existe un registro con fecha ${todayDMY} en el historial. ¿Querés agregar otro registro para hoy?`,
        confirmLabel: 'Sí, cargar igual',
        onConfirm: () => registerDates([today]),
      });
      return;
    }

    if (!isWeekday(today)) {
      openConfirmDialog({
        title: 'Hoy es fin de semana',
        message: `Hoy es ${formatWeekdayLabel(today)}. ¿Seguro que querés cargar horas en fin de semana?`,
        confirmLabel: 'Sí, cargar',
        onConfirm: () => registerDates([today]),
      });
      return;
    }

    const holidaysMap = resolvedHolidaysByYear.get(today.getFullYear())
      || await getHolidaysMapForYear(today.getFullYear());
    const todayHoliday = holidaysMap.get(tableInfo.todayKey);
    if (todayHoliday) {
      openConfirmDialog({
        title: 'Hoy es feriado en Argentina',
        message: `Hoy es feriado en Argentina: ${todayHoliday.nombre} (${todayDMY}). ¿Seguro que querés cargar horas hoy?`,
        confirmLabel: 'Sí, cargar igual',
        onConfirm: () => registerDates([today]),
      });
      return;
    }

    registerDates([today]);
  }

  function handleClickFaltantes() {
    if (isRunning) return;
    const cfg = loadConfig();
    if (!isConfigReady(cfg)) {
      openConfigDialog('Completá y guardá tu configuración inicial antes de registrar horas.');
      return;
    }
    openMissingDaysDialog();
  }

  // =========================================================================
  // Estilos (Dark theme coherente con BluePatagon Timetrack)
  // =========================================================================
  function injectStyles() {
    if (document.getElementById(IDS.styles)) return;

    const css = `
      #${IDS.bar} {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 10px;
        margin: 0 0 14px 0;
        padding: 10px 14px;
        background: rgba(26, 29, 33, 0.85);
        border: 1px solid #2f353d;
        border-radius: 12px;
        font-family: 'Inter', system-ui, -apple-system, sans-serif;
      }

      .bp-btn {
        appearance: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        border: 1px solid transparent;
        border-radius: 9999px;
        padding: 8px 16px;
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
        line-height: 1.2;
        cursor: pointer;
        transition: background-color 0.15s ease, border-color 0.15s ease, opacity 0.15s ease, transform 0.08s ease;
        white-space: nowrap;
      }

      .bp-btn:active:not(:disabled) {
        transform: scale(0.98);
      }

      .bp-btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }

      .bp-btn[hidden],
      .bp-quick-links[hidden] {
        display: none;
      }

      .bp-btn-primary {
        background: #0b63a8;
        color: #ffffff;
        box-shadow: 0 2px 8px rgba(11, 99, 168, 0.35);
      }

      .bp-btn-primary:hover:not(:disabled) {
        background: #0e74c4;
      }

      .bp-btn-emerald {
        background: #15803d;
        color: #ffffff;
        box-shadow: 0 2px 8px rgba(21, 128, 61, 0.3);
      }

      .bp-btn-emerald:hover:not(:disabled) {
        background: #16a34a;
      }

      .bp-btn-emerald.bp-is-done {
        background: #1f2937;
        color: #86efac;
        border-color: #15803d;
        box-shadow: none;
      }

      .bp-btn-emerald.bp-is-done:hover:not(:disabled) {
        background: #273244;
      }

      .bp-btn-secondary {
        background: #252a31;
        color: #e5e7eb;
        border-color: #3a424d;
      }

      .bp-btn-secondary:hover:not(:disabled) {
        background: #2f353d;
      }

      .bp-btn-ghost {
        background: transparent;
        color: #9ca3af;
        border-color: transparent;
        padding: 8px 10px;
      }

      .bp-btn-ghost:hover:not(:disabled) {
        color: #e5e7eb;
        background: #252a31;
      }

      .bp-btn-icon {
        width: 34px;
        height: 34px;
        padding: 0;
        font-size: 15px;
      }

      .bp-btn-stop {
        background: #7f1d1d;
        color: #fecaca;
        border-color: #991b1b;
        padding: 4px 10px;
        font-size: 12px;
      }

      .bp-btn-stop:hover:not(:disabled) {
        background: #991b1b;
      }

      .bp-autofill-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 20px;
        height: 20px;
        padding: 0 6px;
        border-radius: 9999px;
        background: rgba(255, 255, 255, 0.22);
        color: #ffffff;
        font-size: 11px;
        font-weight: 700;
      }

      #${IDS.statusWrap} {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        margin-left: auto;
        padding: 5px 12px;
        border-radius: 9999px;
        font-size: 12px;
        font-weight: 500;
        background: #252a31;
        color: #e5e7eb;
        border: 1px solid #3a424d;
        max-width: 100%;
      }

      #${IDS.statusWrap}[hidden] {
        display: none;
      }

      #${IDS.statusWrap}[data-tone="success"] {
        background: rgba(21, 128, 61, 0.2);
        border-color: #15803d;
        color: #86efac;
      }

      #${IDS.statusWrap}[data-tone="error"] {
        background: rgba(185, 28, 28, 0.2);
        border-color: #dc2626;
        color: #fca5a5;
      }

      #${IDS.statusWrap}[data-tone="warn"] {
        background: rgba(180, 83, 9, 0.22);
        border-color: #d97706;
        color: #fcd34d;
      }

      /* Diálogos nativos */
      dialog.bp-autofill-dialog {
        color-scheme: dark;
        box-sizing: border-box;
        width: min(460px, calc(100vw - 32px));
        max-height: calc(100vh - 48px);
        padding: 0;
        border: 1px solid #2f353d;
        border-radius: 14px;
        background: #1a1d21;
        color: #f3f4f6;
        box-shadow: 0 24px 48px rgba(0, 0, 0, 0.6);
        font-family: 'Inter', system-ui, -apple-system, sans-serif;
        overflow: hidden;
      }

      dialog.bp-autofill-dialog.bp-dialog-wide {
        width: min(520px, calc(100vw - 32px));
      }

      dialog.bp-autofill-dialog::backdrop {
        background: rgba(0, 0, 0, 0.68);
        backdrop-filter: blur(2px);
      }

      dialog.bp-autofill-dialog[open] {
        display: flex;
        flex-direction: column;
      }

      .bp-dialog-header {
        padding: 16px 20px;
        border-bottom: 1px solid #2f353d;
      }

      .bp-dialog-title {
        margin: 0;
        font-size: 16px;
        font-weight: 700;
        color: #f9fafb;
      }

      .bp-dialog-body {
        padding: 16px 20px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }

      .bp-dialog-footer {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 10px;
        padding: 14px 20px;
        border-top: 1px solid #2f353d;
        background: #15181c;
      }

      .bp-mr-auto {
        margin-right: auto;
      }

      .bp-dialog-text {
        margin: 0;
        font-size: 14px;
        line-height: 1.5;
        color: #d1d5db;
      }

      .bp-summary-box {
        padding: 10px 12px;
        border-radius: 8px;
        background: #23272e;
        border: 1px solid #323842;
        font-size: 12.5px;
        color: #cbd5e1;
        line-height: 1.4;
      }

      .bp-toggle-row {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 13px;
        color: #d1d5db;
        cursor: pointer;
        user-select: none;
      }

      .bp-quick-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 12px;
      }

      .bp-quick-links {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }

      .bp-muted-text {
        color: #9ca3af;
      }

      .bp-link-btn {
        background: none;
        border: none;
        padding: 0;
        color: #60a5fa;
        font-family: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }

      .bp-link-btn:hover {
        text-decoration: underline;
      }

      .bp-days-list {
        display: flex;
        flex-direction: column;
        gap: 6px;
        max-height: 260px;
        overflow-y: auto;
        padding-right: 4px;
      }

      .bp-day-item {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 12px;
        border-radius: 8px;
        background: #23272e;
        border: 1px solid #2f353d;
        cursor: pointer;
        user-select: none;
        transition: border-color 0.12s ease, background-color 0.12s ease;
      }

      .bp-day-item:hover {
        border-color: #0b63a8;
        background: #282d36;
      }

      .bp-day-label {
        font-size: 13.5px;
        font-weight: 500;
        color: #f3f4f6;
      }

      .bp-day-tags {
        margin-left: auto;
        display: inline-flex;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: 6px;
      }

      .bp-day-tag {
        padding: 2px 7px;
        border-radius: 9999px;
        font-size: 11px;
        background: #374151;
        color: #d1d5db;
      }

      .bp-day-tag-holiday {
        background: rgba(180, 83, 9, 0.25);
        border: 1px solid rgba(217, 119, 6, 0.6);
        color: #fcd34d;
        font-weight: 600;
      }

      .bp-day-holiday {
        border-color: rgba(217, 119, 6, 0.4);
      }

      .bp-empty-state {
        padding: 18px 14px;
        text-align: center;
        font-size: 13px;
        color: #9ca3af;
        border: 1px dashed #374151;
        border-radius: 8px;
      }

      .bp-config-form {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }

      .bp-field {
        display: flex;
        flex-direction: column;
        gap: 5px;
      }

      .bp-field-label {
        font-size: 12px;
        font-weight: 600;
        color: #9ca3af;
        text-transform: uppercase;
        letter-spacing: 0.03em;
      }

      .bp-input {
        box-sizing: border-box;
        width: 100%;
        padding: 8px 10px;
        border-radius: 8px;
        border: 1px solid #3a424d;
        background: #23272e;
        color: #f3f4f6;
        font-family: inherit;
        font-size: 13.5px;
      }

      .bp-input:focus {
        outline: none;
        border-color: #0e74c4;
        box-shadow: 0 0 0 2px rgba(14, 116, 196, 0.28);
      }

      .bp-textarea {
        resize: vertical;
        min-height: 54px;
      }

      .bp-select {
        color-scheme: dark;
        cursor: pointer;
      }

      .bp-select option {
        background: #23272e;
        color: #f3f4f6;
      }

      .bp-holidays-box {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 10px 12px;
        border-radius: 10px;
        background: #20242b;
        border: 1px solid #323842;
      }

      .bp-holidays-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 8px;
      }

      .bp-holidays-title {
        font-size: 12px;
        font-weight: 700;
        color: #e5e7eb;
      }

      .bp-holidays-status {
        font-size: 12px;
        color: #9ca3af;
        line-height: 1.4;
      }

      .bp-holiday-chips {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }

      .bp-holiday-chip {
        appearance: none;
        display: inline-flex;
        align-items: center;
        padding: 4px 10px;
        border-radius: 9999px;
        border: 1px solid #3a424d;
        background: #2a3038;
        color: #e5e7eb;
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
        text-align: left;
      }

      .bp-holiday-chip:hover {
        border-color: #0e74c4;
        background: #313944;
      }

      .bp-holiday-chip-next {
        border-color: rgba(217, 119, 6, 0.65);
        background: rgba(180, 83, 9, 0.18);
        color: #fde68a;
      }

      .bp-holiday-chip-next:hover {
        border-color: #f59e0b;
        background: rgba(180, 83, 9, 0.28);
      }

      .bp-holiday-chip.bp-chip-active {
        border-color: #15803d;
        background: rgba(21, 128, 61, 0.22);
        color: #86efac;
      }

      .bp-holiday-chip.bp-chip-active:hover {
        background: rgba(21, 128, 61, 0.32);
      }

      @media (max-width: 640px) {
        #${IDS.bar} {
          justify-content: center;
        }
        #${IDS.statusWrap} {
          margin-left: 0;
          width: 100%;
          justify-content: center;
        }
      }
    `;

    const styleEl = document.createElement('style');
    styleEl.id = IDS.styles;
    styleEl.textContent = css;
    document.head.appendChild(styleEl);
  }

  // =========================================================================
  // Inyección de barra y observadores
  // =========================================================================
  function ensureToolbar() {
    const historial = document.querySelector(SELECTORS.historial);
    const header = historial ? historial.querySelector(SELECTORS.headerHoras) : null;
    if (!historial || !header) return;

    injectStyles();

    if (!document.getElementById(IDS.bar)) {
      const btnHoy = el('button', {
        id: IDS.btnHoy,
        type: 'button',
        className: 'bp-btn bp-btn-emerald',
        onClick: handleClickHoy,
      });

      const btnFaltantes = el('button', {
        id: IDS.btnFaltantes,
        type: 'button',
        className: 'bp-btn bp-btn-secondary',
        onClick: handleClickFaltantes,
      });

      const btnConfig = el('button', {
        id: IDS.btnConfig,
        type: 'button',
        className: 'bp-btn bp-btn-secondary bp-btn-icon',
        title: 'Configurar valores por defecto',
        'aria-label': 'Configurar valores por defecto',
        text: '⚙️',
        onClick: () => openConfigDialog(),
      });

      const statusText = el('span', { id: IDS.statusText });
      const btnStop = el('button', {
        id: IDS.btnStop,
        type: 'button',
        className: 'bp-btn bp-btn-stop',
        text: 'Detener',
        hidden: true,
        onClick: () => {
          cancelRequested = true;
          btnStop.disabled = true;
          showStatus('Deteniendo después del día actual...', 'warn');
        },
      });

      const statusWrap = el('div', {
        id: IDS.statusWrap,
        'aria-live': 'polite',
        hidden: true,
      }, [statusText, btnStop]);

      const bar = el('div', { id: IDS.bar }, [
        btnHoy,
        btnFaltantes,
        btnConfig,
        statusWrap,
      ]);

      header.insertAdjacentElement('afterend', bar);
      refreshBadges();
    }

    if (!holidaysPrewarmed) {
      holidaysPrewarmed = true;
      fetchArgentinaHolidays(getTodayLocal().getFullYear()).then(() => {
        if (!isRunning) refreshBadges();
      });
    }

    // Observar cambios en la tabla para actualizar badges automáticamente
    const tbody = document.querySelector(SELECTORS.tablaBody);
    if (tbody && tbody !== observedTbody) {
      if (tbodyObserver) tbodyObserver.disconnect();
      observedTbody = tbody;
      tbodyObserver = new MutationObserver(() => {
        if (!isRunning) refreshBadges();
      });
      tbodyObserver.observe(tbody, { childList: true, subtree: true, characterData: true });
      refreshBadges();
    }
  }

  function init() {
    ensureToolbar();

    const bodyObserver = new MutationObserver(() => {
      ensureToolbar();
    });
    bodyObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
