let db;
const dbRequest = indexedDB.open("TimeTrackerDB", 4);

dbRequest.onupgradeneeded = (e) => {
    db = e.target.result;
    if (!db.objectStoreNames.contains("logs")) {
        const logsStore = db.createObjectStore("logs", { keyPath: "id", autoIncrement: true });
        logsStore.createIndex("byClientId", "clientId", { unique: true });
    } else {
        // Version 4: add the byClientId index used for cross-device sync lookups.
        const logsStore = e.target.transaction.objectStore("logs");
        if (!logsStore.indexNames.contains("byClientId")) {
            logsStore.createIndex("byClientId", "clientId", { unique: true });
        }
    }
    if (!db.objectStoreNames.contains("timerState")) {
        db.createObjectStore("timerState", { keyPath: "id" });
    }
};

dbRequest.onsuccess = (e) => {
    db = e.target.result;
    // Backfill clientId on legacy rows before any render or sync touches them.
    // Rows created before the byClientId identity existed can otherwise never be
    // pushed (syncToCloud skips rows without a clientId) and never be recovered
    // by a full pull, because they have no server copy.
    backfillClientIds().then(() => {
        renderLogs();
        restoreTimerState();
        checkConnectivity();
        if (isAuthenticated()) { performSync(); }
        if (localStorage.getItem('invoicingMode') === 'true' && window.matchMedia('(min-width: 768px)').matches) { enterInvoicingMode(); }
    });
};
dbRequest.onerror = () => alert("Database failure. Allow local storage permissions.");

let clientIdBackfillDone = false;

// Assign a clientId to every local row that predates the cross-device identity.
// Runs once per page load and completes before the first sync, so no row is
// skipped by the push filter. The unique byClientId index ignores rows whose
// clientId is undefined, so this cannot collide.
function backfillClientIds() {
    return new Promise((resolve) => {
        if (!db || clientIdBackfillDone) { resolve(); return; }
        clientIdBackfillDone = true;
        const tx = db.transaction(['logs'], 'readwrite');
        const store = tx.objectStore('logs');
        const request = store.openCursor();
        request.onsuccess = (event) => {
            const cursor = event.target.result;
            if (!cursor) return;
            const log = cursor.value;
            if (log && !log.clientId) {
                log.clientId = generateUuid();
                cursor.update(log);
            }
            cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
    });
}

// Clear all local log rows. Used when a different account signs in on this
// device so one user's data can never be pushed under another user's token.
function clearLocalLogs() {
    return new Promise((resolve, reject) => {
        if (!db) { resolve(); return; }
        const tx = db.transaction(['logs'], 'readwrite');
        const store = tx.objectStore('logs');
        const request = store.clear();
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
    });
}

let timerInterval = null, startTime = null, isRunning = false, arrivalTime = null, startMileage = null, arrivalMileage = null, travelMileage = null, editingLogId = null, pendingResumeLogId = null, requestMileage = localStorage.getItem('requestMileage') === 'true', isRemote = false, currentJobType = 'travel';

// Helper function to robustly check if a log entry is remote work
function isRemoteLog(log) {
    if (!log) return false;
    const val = log.isRemote;
    if (val === true || val === 1 || val === '1') return true;
    if (typeof val === 'string' && val.toLowerCase() === 'true') return true;
    return false;
}

// Helper to format Job Type for active timer label display
function getJobTypeLabel(type) {
    if (type === 'remote') return 'Remote Work';
    if (type === 'onsite') return 'On-Site';
    return 'Travel';
}

// Generate a v4 UUID for a log's stable cross-device identity (clientId).
function generateUuid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

// Save timer state to IndexedDB
function saveTimerState() {
    if (!db) return;
    if (!db.objectStoreNames.contains("timerState")) return;
    const transaction = db.transaction(["timerState"], "readwrite");
    const store = transaction.objectStore("timerState");
    const state = {
        id: "current",
        startTime: startTime,
        isRunning: isRunning,
        arrivalTime: arrivalTime,
        startMileage: startMileage,
        arrivalMileage: arrivalMileage,
        travelMileage: travelMileage,
        client: clientInput.value.trim(),
        isRemote: isRemote,
        jobType: currentJobType,
        resumeLogId: pendingResumeLogId
    };
    store.put(state);
}

// Restore timer state from IndexedDB
function restoreTimerState() {
    if (!db) return;
    if (!db.objectStoreNames.contains("timerState")) return;
    const transaction = db.transaction(["timerState"], "readonly");
    const store = transaction.objectStore("timerState");
    const request = store.get("current");

    request.onsuccess = () => {
        const state = request.result;
        if (!state || !state.isRunning) return;

        startTime = state.startTime;
        arrivalTime = state.arrivalTime;
        startMileage = state.startMileage;
        arrivalMileage = state.arrivalMileage;
        travelMileage = state.travelMileage ?? (startMileage !== null && arrivalMileage !== null ? arrivalMileage - startMileage : null);
        currentJobType = state.jobType || (isRemoteLog(state) ? 'remote' : 'travel');
        isRemote = (currentJobType === 'remote');
        pendingResumeLogId = (state.resumeLogId !== null && state.resumeLogId !== undefined) ? state.resumeLogId : null;
        isRunning = true;
        clientInput.value = state.client;
        clientInput.disabled = true;
        activeClientLabel.textContent = "Tracking (" + getJobTypeLabel(currentJobType) + "): " + state.client;

        const hasTravel = (currentJobType === 'travel');

        if (hasTravel) {
            if (arrivalTime) {
                updateTimerButtons('travel-arrived');
            } else {
                updateTimerButtons('travel-need-arrival');
            }
        } else {
            updateTimerButtons('running-onsite');
        }
        liveTimer.classList.add('running');

        arrivalBadge.classList.add('hidden');

        // If arrival time was set, show the badge
        if (arrivalTime) {
            const travelMs = arrivalTime - startTime;
            const timeString = new Date(arrivalTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            arrivalBadge.textContent = "Arrived at " + timeString + " (Travel: " + formatDuration(travelMs) + ")";
            arrivalBadge.classList.remove('hidden');
        }

        timerInterval = setInterval(updateLiveDisplay, 1000);

        if (hasTravel && requestMileage && startMileage === null) {
            startMileageInput.value = '';
            startMileageModal.classList.remove('hidden');
            startMileageInput.focus({ preventScroll: true });
        } else if (hasTravel && requestMileage && arrivalMileage === null && arrivalTime) {
            arrivalMileageInput.value = '';
            arrivalMileageModal.classList.remove('hidden');
            arrivalMileageInput.focus({ preventScroll: true });
        }
    };
}

// Clear timer state from IndexedDB
function clearTimerState() {
    if (!db) return;
    if (!db.objectStoreNames.contains("timerState")) return;
    const transaction = db.transaction(["timerState"], "readwrite");
    const store = transaction.objectStore("timerState");
    store.delete("current");
}

const clientInput = document.getElementById('clientInput');
const liveTimer = document.getElementById('liveTimer');
const activeClientLabel = document.getElementById('activeClientLabel');
const startButtonsGroup = document.getElementById('startButtonsGroup');
const btnStartRemote = document.getElementById('btnStartRemote');
const btnStartOnSite = document.getElementById('btnStartOnSite');
const btnStartTravel = document.getElementById('btnStartTravel');
const btnEndTimer = document.getElementById('btnEndTimer');
const notesModal = document.getElementById('notesModal');
const notesInput = document.getElementById('notesInput');
const btnSaveLog = document.getElementById('btnSaveLog');
const billableInputs = document.getElementsByName('billableTime');
const logHistory = document.getElementById('logHistory');
const btnCsv = document.getElementById('btnCsv');
const csvModal = document.getElementById('csvModal');
const btnCsvExport = document.getElementById('btnCsvExport');
const btnCsvImport = document.getElementById('btnCsvImport');
const btnClear = document.getElementById('btnClear');
const clearConfirmModal = document.getElementById('clearConfirmModal');
const btnCancelClear = document.getElementById('btnCancelClear');
const btnConfirmClear = document.getElementById('btnConfirmClear');
const deleteConfirmModal = document.getElementById('deleteConfirmModal');
const btnCancelDelete = document.getElementById('btnCancelDelete');
const btnConfirmDelete = document.getElementById('btnConfirmDelete');
let pendingDeleteId = null;
const btnMarkArrival = document.getElementById('btnMarkArrival');
const arrivalBadge = document.getElementById('arrivalBadge');
const toggleMileage = document.getElementById('toggleMileage');

const btnOpenReport = document.getElementById('btnOpenReport');
const btnUserMenu = document.getElementById('btnUserMenu');
const userDropdown = document.getElementById('userDropdown');
const btnChangePasswordDropdown = document.getElementById('btnChangePasswordDropdown');
const btnLogoutDropdown = document.getElementById('btnLogoutDropdown');
const userMenuWrapper = document.getElementById('userMenuWrapper');
const reportModal = document.getElementById('reportModal');
const btnCloseReport = document.getElementById('btnCloseReport');
const reportContent = document.getElementById('reportContent');
const btnPrintReportAction = document.getElementById('btnPrintReportAction');
const printArea = document.getElementById('printArea');

const reportRangeModal = document.getElementById('reportRangeModal');
const btnCancelReportRange = document.getElementById('btnCancelReportRange');
const btnGenerateReport = document.getElementById('btnGenerateReport');
const reportRangeInputs = document.getElementsByName('reportRange');
const customRangeInputs = document.getElementById('customRangeInputs');
const reportStartDate = document.getElementById('reportStartDate');
const reportEndDate = document.getElementById('reportEndDate');

const btnPushToItflow = document.getElementById('btnPushToItflow');
const btnItflowSettingsDropdown = document.getElementById('btnItflowSettingsDropdown');
const itflowSettingsModal = document.getElementById('itflowSettingsModal');
const btnCloseItflowSettings = document.getElementById('btnCloseItflowSettings');
const btnSaveItflowSettings = document.getElementById('btnSaveItflowSettings');
const itflowBridgeUrl = document.getElementById('itflowBridgeUrl');
const itflowBridgeToken = document.getElementById('itflowBridgeToken');

let currentReportLogs = [];
let currentReportRange = { start: null, end: null };

const startMileageModal = document.getElementById('startMileageModal');
const startMileageInput = document.getElementById('startMileageInput');
const btnCancelStartMileage = document.getElementById('btnCancelStartMileage');
const btnSaveStartMileage = document.getElementById('btnSaveStartMileage');

const arrivalMileageModal = document.getElementById('arrivalMileageModal');
const arrivalMileageInput = document.getElementById('arrivalMileageInput');
const btnCancelArrivalMileage = document.getElementById('btnCancelArrivalMileage');
const btnSaveArrivalMileage = document.getElementById('btnSaveArrivalMileage');

const editModal = document.getElementById('editModal');
    const editClient = document.getElementById('editClient');
    const editStartTime = document.getElementById('editStartTime');
    const editArrivalTime = document.getElementById('editArrivalTime');
    const editEndTime = document.getElementById('editEndTime');
    const editNotes = document.getElementById('editNotes');
    const editParts = document.getElementById('editParts');
    const editMileage = document.getElementById('editMileage');
    const editJobTypeInputs = document.getElementsByName('editJobType');
    const editBillableTime = document.getElementById('editBillableTime');
    const editInvoiceNumber = document.getElementById('editInvoiceNumber');
    const btnCancelEdit = document.getElementById('btnCancelEdit');
    const btnSaveEdit = document.getElementById('btnSaveEdit');

const addEntryModal = document.getElementById('addEntryModal');
    const addClient = document.getElementById('addClient');
    const addStartTime = document.getElementById('addStartTime');
    const addEndTime = document.getElementById('addEndTime');
    const addArrivalTime = document.getElementById('addArrivalTime');
    const addNotes = document.getElementById('addNotes');
    const addParts = document.getElementById('addParts');
    const addBillableTime = document.getElementById('addBillableTime');
    const addMileage = document.getElementById('addMileage');
    const addJobTypeInputs = document.getElementsByName('addJobType');
    const btnCancelAdd = document.getElementById('btnCancelAdd');
    const btnSaveAdd = document.getElementById('btnSaveAdd');

const btnAddEntry = document.getElementById('btnAddEntry');

// Invoicing mode elements
const btnInvoicingMode = document.getElementById('btnInvoicingMode');
const invoicingContainer = document.getElementById('invoicingContainer');
const invoicingGridBody = document.getElementById('invoicingGridBody');
const invoicingGrid = document.getElementById('invoicingGrid');
const btnExitInvoicing = document.getElementById('btnExitInvoicing');
const recentLogsSection = document.getElementById('recentLogsSection');
let isInvoicingMode = false;

// Auth modal elements
const authModal = document.getElementById('authModal');
const authEmail = document.getElementById('authEmail');
const authPassword = document.getElementById('authPassword');
const authBtn = document.getElementById('authBtn');
const authError = document.getElementById('authError');
const tabLoginAuth = document.getElementById('tabLoginAuth');
const tabRegisterAuth = document.getElementById('tabRegisterAuth');
const tabChangePasswordAuth = document.getElementById('tabChangePasswordAuth');
const changePasswordSection = document.getElementById('changePasswordSection');
const changeCurrentPassword = document.getElementById('changeCurrentPassword');
const changeNewPassword = document.getElementById('changeNewPassword');
const changeConfirmPassword = document.getElementById('changeConfirmPassword');
const changePasswordBtn = document.getElementById('changePasswordBtn');
const changePasswordError = document.getElementById('changePasswordError');
const changePasswordSuccess = document.getElementById('changePasswordSuccess');
const btnCloseAuth = document.getElementById('btnCloseAuth');
let isLoginMode = true;

const partsModal = document.getElementById('partsModal');
const partsInput = document.getElementById('partsInput');
const btnSaveParts = document.getElementById('btnSaveParts');
const btnSkipParts = document.getElementById('btnSkipParts');

document.querySelectorAll('main .modal-overlay').forEach((modal) => document.body.appendChild(modal));

function updateTimerButtons(state) {
    if (state === 'idle') {
        if (startButtonsGroup) startButtonsGroup.classList.remove('hidden');
        if (btnEndTimer) btnEndTimer.classList.add('hidden');
        btnMarkArrival.classList.add('hidden');
        arrivalBadge.classList.add('hidden');
    } else if (state === 'running-onsite') {
        if (startButtonsGroup) startButtonsGroup.classList.add('hidden');
        if (btnEndTimer) btnEndTimer.classList.remove('hidden');
        btnMarkArrival.classList.add('hidden');
    } else if (state === 'travel-need-arrival') {
        if (startButtonsGroup) startButtonsGroup.classList.add('hidden');
        if (btnEndTimer) btnEndTimer.classList.add('hidden');
        btnMarkArrival.classList.remove('hidden');
        arrivalBadge.classList.add('hidden');
    } else if (state === 'travel-arrived') {
        if (startButtonsGroup) startButtonsGroup.classList.add('hidden');
        if (btnEndTimer) btnEndTimer.classList.remove('hidden');
        btnMarkArrival.classList.add('hidden');
    }
}

function startTimer(type) {
    const clientName = clientInput.value.trim();
    if (!clientName) { alert("Please input a Client Name first."); return; }

    currentJobType = type;
    isRemote = (type === 'remote');
    const hasTravel = (type === 'travel');

    isRunning = true;
    startTime = Date.now();
    arrivalTime = null;
    startMileage = null;
    arrivalMileage = null;
    travelMileage = null;

    clientInput.disabled = true;
    activeClientLabel.textContent = "Tracking (" + getJobTypeLabel(type) + "): " + clientName;

    if (hasTravel) {
        updateTimerButtons('travel-need-arrival');
    } else {
        updateTimerButtons('running-onsite');
    }
    liveTimer.classList.add('running');

    timerInterval = setInterval(updateLiveDisplay, 1000);

    saveTimerState();

    if (hasTravel && requestMileage) {
        startMileageInput.value = '';
        startMileageModal.classList.remove('hidden');
        startMileageInput.focus({ preventScroll: true });
    } else {
        startMileage = null;
    }
}

if (btnStartRemote) btnStartRemote.addEventListener('click', () => startTimer('remote'));
if (btnStartOnSite) btnStartOnSite.addEventListener('click', () => startTimer('onsite'));
if (btnStartTravel) btnStartTravel.addEventListener('click', () => startTimer('travel'));

// Resume timer against an existing log (remote entries only).
// Loads the existing entry, starts a new remote session, and on End Timer
// merges the new session's duration into the existing entry instead of
// creating a separate log.
window.resumeTimer = function(id) {
    if (isRunning) {
        alert('A timer is already running. End the current timer before starting another.');
        return;
    }
    if (!db) return;

    const transaction = db.transaction(["logs"], "readonly");
    const store = transaction.objectStore("logs");
    const request = store.get(id);

    request.onsuccess = () => {
        const log = request.result;
        if (!log) {
            alert('Could not find that log entry.');
            return;
        }
        if (!isRemoteLog(log)) {
            alert('Only remote entries can be resumed.');
            return;
        }

        pendingResumeLogId = id;
        clientInput.value = log.client;
        startTimer('remote');
    };

    request.onerror = () => {
        alert('Failed to load the log entry to resume.');
    };
};

if (btnEndTimer) {
    btnEndTimer.addEventListener('click', () => {
        clearInterval(timerInterval);
        isRunning = false;
        clearTimerState();
        updateTimerButtons('idle');
        liveTimer.classList.remove('running');
        clientInput.disabled = false;
        activeClientLabel.textContent = "";
        for (const input of billableInputs) {
            input.checked = (input.value === '1');
        }
        notesModal.classList.remove('hidden');
        notesInput.focus({ preventScroll: true });
    });
}

// Mileage toggle
toggleMileage.addEventListener('change', () => {
    requestMileage = toggleMileage.checked;
    localStorage.setItem('requestMileage', requestMileage.toString());
});

// Initialize mileage toggle from localStorage
toggleMileage.checked = requestMileage;

btnMarkArrival.addEventListener('click', () => {
    if (!isRunning || currentJobType !== 'travel' || arrivalTime) return;
    arrivalTime = Date.now();
    btnMarkArrival.classList.add('hidden');

    const travelMs = arrivalTime - startTime;
    const timeString = new Date(arrivalTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    arrivalBadge.textContent = "Arrived at " + timeString + " (Travel: " + formatDuration(travelMs) + ")";
    arrivalBadge.classList.remove('hidden');

    // After arrival, show the End Timer button
    if (btnEndTimer) btnEndTimer.classList.remove('hidden');

    // Show arrival mileage modal if mileage is requested
    if (requestMileage) {
        arrivalMileageInput.value = '';
        arrivalMileageModal.classList.remove('hidden');
        arrivalMileageInput.focus({ preventScroll: true });
    } else {
        arrivalMileage = null;
    }

    saveTimerState();
});

function updateLiveDisplay() {
    const elapsedMs = Date.now() - startTime;
    liveTimer.textContent = formatDuration(elapsedMs);
}

function formatDuration(ms) {
    const totalSecs = Math.floor(ms / 1000);
    const hrs = String(Math.floor(totalSecs / 3600)).padStart(2, '0');
    const mins = String(Math.floor((totalSecs % 3600) / 60)).padStart(2, '0');
    const secs = String(totalSecs % 60).padStart(2, '0');
    return hrs + ":" + mins + ":" + secs;
}

function formatDecimalQuarter(ms) {
    const totalMinutes = ms / 1000 / 60;
    const quarterHours = Math.ceil(totalMinutes / 15) * 15 / 60;
    return quarterHours.toFixed(2).replace(/\.00$/, '');
}

// --- Consolidated time/date helpers ---
// Epoch-ms fields (startMs / arrivalMs / endMs) are the single source of truth.
// The *_Offset fields store minutes east of UTC at capture time so the
// authored wall-clock can still be reconstructed. Rendering always shifts the
// instant by its offset and formats in UTC, which yields the wall-clock the
// user entered regardless of the device's current timezone. Rows without a
// stored offset fall back to the browser's offset for that instant.

function offsetMinutesOf(d) {
    return -d.getTimezoneOffset();
}

// Shift an instant so that reading the result as UTC yields its wall-clock.
function wallClockMs(ms, offset) {
    if (ms === null || ms === undefined || isNaN(ms)) return null;
    const off = (typeof offset === 'number' && isFinite(offset)) ? offset : offsetMinutesOf(new Date(ms));
    return ms + off * 60000;
}

function toWallClockDate(ms, offset) {
    const wc = wallClockMs(ms, offset);
    return wc === null ? null : new Date(wc);
}

function formatLogTime(ms, offset) {
    const d = toWallClockDate(ms, offset);
    if (!d || isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
}

function formatLogDateTime(ms, offset) {
    const d = toWallClockDate(ms, offset);
    if (!d || isNaN(d.getTime())) return '';
    return d.toLocaleString([], { timeZone: 'UTC' });
}

function formatLogDate(ms, offset, options) {
    const d = toWallClockDate(ms, offset);
    if (!d || isNaN(d.getTime())) return '';
    return d.toLocaleDateString([], Object.assign({ timeZone: 'UTC' }, options || {}));
}

// YYYY-MM-DDTHH:mm for a datetime-local input, in the authored wall-clock.
function formatWallClockDateTimeLocal(ms, offset) {
    const d = toWallClockDate(ms, offset);
    if (!d || isNaN(d.getTime())) return '';
    const year = d.getUTCFullYear();
    const month = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    const hours = String(d.getUTCHours()).padStart(2, '0');
    const minutes = String(d.getUTCMinutes()).padStart(2, '0');
    return `${year}-${month}-${day}T${hours}:${minutes}`;
}

function toDecimalHours(ms) {
    if (ms === null || ms === undefined || isNaN(ms)) return '0';
    return (ms / (1000 * 60 * 60)).toFixed(2);
}

// Resolve a log's epoch-ms fields. Epoch ms is the only stored representation.
function logStartMs(log) {
    return (log.startMs !== null && log.startMs !== undefined) ? log.startMs : null;
}

function logEndMs(log) {
    return (log.endMs !== null && log.endMs !== undefined) ? log.endMs : null;
}

function logArrivalMs(log) {
    return (log.arrivalMs !== null && log.arrivalMs !== undefined) ? log.arrivalMs : null;
}

function logDurationMs(log) {
    if (log.durationMs !== null && log.durationMs !== undefined) return log.durationMs;
    const s = logStartMs(log);
    const e = logEndMs(log);
    return (s !== null && e !== null) ? e - s : null;
}

// ISO 8601 with an explicit offset, e.g. 2026-09-15T15:00:00.000-05:00. Carries
// both the absolute instant and the authored wall-clock for CSV round-tripping.
function toIsoWithOffset(ms, offset) {
    if (ms === null || ms === undefined || isNaN(ms)) return '';
    const off = (typeof offset === 'number' && isFinite(offset)) ? offset : offsetMinutesOf(new Date(ms));
    const sign = off >= 0 ? '+' : '-';
    const abs = Math.abs(off);
    const hh = String(Math.floor(abs / 60)).padStart(2, '0');
    const mm = String(abs % 60).padStart(2, '0');
    return new Date(ms + off * 60000).toISOString().replace('Z', `${sign}${hh}:${mm}`);
}

// Extract minutes east of UTC from an ISO string. Returns null when the string
// carries no explicit offset (e.g. a 'Z' suffix) so the caller can fall back to
// the browser offset rather than treating it as true UTC.
function parseOffsetMinutesFromIso(iso) {
    if (!iso) return null;
    const m = /([+-])(\d{2}):?(\d{2})$/.exec(iso);
    if (m) {
        const sign = m[1] === '-' ? -1 : 1;
        return sign * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10));
    }
    return null;
}

// Prefer an explicit offset embedded in an ISO string; otherwise use the
// browser's offset for that instant.
function deriveOffsetMinutes(iso, ms) {
    const fromIso = parseOffsetMinutesFromIso(iso);
    if (fromIso !== null) return fromIso;
    return (ms === null || ms === undefined || isNaN(ms)) ? null : offsetMinutesOf(new Date(ms));
}

function formatBillableTime(travelMs, onSiteMs, durationMs) {
    let totalMs;
    if (travelMs && onSiteMs) {
        totalMs = travelMs + onSiteMs;
    } else if (durationMs) {
        totalMs = durationMs;
    } else {
        return '1';
    }
    const totalMinutes = totalMs / 1000 / 60;
    const quarterHours = Math.max(1, Math.ceil(totalMinutes / 15) * 15 / 60);
    return quarterHours.toFixed(2).replace(/\.00$/, '');
}

let pendingEndTime = null;
let pendingNotes = "";
let pendingBillableTime = "1";

btnSaveLog.addEventListener('click', () => {
    pendingEndTime = Date.now();

    let selectedBillableTime = '1';
    for (const input of billableInputs) {
        if (input.checked) {
            selectedBillableTime = input.value;
            break;
        }
    }

    pendingNotes = notesInput.value.trim();
    pendingBillableTime = selectedBillableTime;

    notesModal.classList.add('hidden');

    if (isRemote) {
        if (pendingResumeLogId !== null) {
            mergeResumeIntoLog();
        } else {
            finalizeAndSaveLog("");
        }
    } else {
        partsInput.value = '';
        partsModal.classList.remove('hidden');
        partsInput.focus({ preventScroll: true });
    }
});

function finalizeAndSaveLog(partsText) {
    const durationMs = pendingEndTime - startTime;
    const now = Date.now();
    const newLog = {
        client: clientInput.value.trim(),
        startMs: startTime,
        endMs: pendingEndTime,
        arrivalMs: arrivalTime || null,
        startOffset: offsetMinutesOf(new Date(startTime)),
        endOffset: offsetMinutesOf(new Date(pendingEndTime)),
        arrivalOffset: arrivalTime ? offsetMinutesOf(new Date(arrivalTime)) : null,
        durationMs: durationMs,
        notes: pendingNotes,
        parts: partsText || "",
        billableTime: pendingBillableTime,
        travelDurationMs: arrivalTime ? arrivalTime - startTime : null,
        onSiteDurationMs: arrivalTime ? pendingEndTime - arrivalTime : null,
        startMileage: startMileage,
        arrivalMileage: arrivalMileage,
        travelMileage: travelMileage,
        isRemote: isRemote,
        invoiceNumber: "",
        clientId: generateUuid(),
        updatedAt: now,
        lastSyncedUpdatedAt: null,
        wasSynced: false
    };

    btnSaveParts.disabled = true;
    btnSkipParts.disabled = true;

    const transaction = db.transaction(["logs"], "readwrite");
    const store = transaction.objectStore("logs");
    store.add(newLog);

    transaction.oncomplete = () => {
        btnSaveParts.disabled = false;
        btnSkipParts.disabled = false;

        isRunning = false;
        clearInterval(timerInterval);
        clearTimerState();
        liveTimer.textContent = "00:00:00";
        activeClientLabel.textContent = "";
        clientInput.value = "";
        clientInput.disabled = false;
        notesInput.value = "";
        partsInput.value = "";

        for (const input of billableInputs) {
            input.checked = (input.value === '1');
        }

        updateTimerButtons('idle');
        liveTimer.classList.remove('running');

        arrivalTime = null;
        startMileage = null;
        arrivalMileage = null;
        travelMileage = null;
        isRemote = false;
        currentJobType = 'travel';

        partsModal.classList.add('hidden');
        renderLogs();
        syncAfterWrite();
    };

    transaction.onerror = () => {
        btnSaveParts.disabled = false;
        btnSkipParts.disabled = false;
        alert('Failed to save the time log. Please try again.');
    };
}

// Mark an existing log entry as locally mutated:
// - lastSyncedUpdatedAt = null reuses the "never confirmed by the server" marker
//   (the same one used for brand-new entries and CSV imports), so the row is
//   ALWAYS included in the next syncToCloud push — an edit always produces a
//   network request, no matter how recent or clock-skewed the last ack was.
// - updatedAt is bumped to at least 'lastSyncedUpdatedAt + 1ms' so the push
//   passes the server's strict conflict check even when the server-confirmed
//   timestamp is ahead of the local clock. Millisecond precision is preserved
//   end-to-end (the worker no longer truncates to '.000'), so 1ms suffices.
function markLogDirty(log) {
    const now = Date.now();
    const lastConfirmed = (typeof log.lastSyncedUpdatedAt === 'number' && log.lastSyncedUpdatedAt > 0) ? log.lastSyncedUpdatedAt : 0;
    log.updatedAt = Math.max(now, lastConfirmed + 1);
    log.lastSyncedUpdatedAt = null;
}

// Merge a resumed remote session's timing into the existing log entry
// instead of creating a new one. Extends endMs / durationMs by the new
// session length and appends the new session's notes.
function mergeResumeIntoLog() {
    if (pendingResumeLogId === null || !db) return;

    const resumeId = pendingResumeLogId;
    const sessionDurationMs = pendingEndTime - startTime;

    btnSaveLog.disabled = true;

    const transaction = db.transaction(["logs"], "readwrite");
    const store = transaction.objectStore("logs");
    const request = store.get(resumeId);

    request.onsuccess = () => {
        const log = request.result;
        if (!log) {
            btnSaveLog.disabled = false;
            pendingResumeLogId = null;
            alert('Could not find the original log entry to merge into.');
            return;
        }

        const newEnd = pendingEndTime;
        const newDurationMs = (log.durationMs || 0) + sessionDurationMs;

        log.endMs = newEnd;
        log.endOffset = offsetMinutesOf(new Date(newEnd));
        log.durationMs = newDurationMs;

        const sessionNote = pendingNotes;
        if (sessionNote && sessionNote.trim() !== '') {
            const existing = (log.notes && log.notes.trim() !== '') ? log.notes : '';
            log.notes = existing ? (existing + ' | ' + sessionNote) : sessionNote;
        }

        if (pendingBillableTime && pendingBillableTime !== '1') {
            const existingBillable = parseFloat(log.billableTime);
            const newBillable = parseFloat(pendingBillableTime);
            if (!isNaN(existingBillable) && !isNaN(newBillable)) {
                const combined = (existingBillable + newBillable).toFixed(2);
                log.billableTime = combined.replace(/\.00$/, '');
            } else {
                log.billableTime = pendingBillableTime;
            }
        }

        markLogDirty(log);

        const putRequest = store.put(log);
        putRequest.onerror = () => {
            btnSaveLog.disabled = false;
            pendingResumeLogId = null;
            alert('Failed to merge the resumed session into the log entry.');
        };
    };

    request.onerror = () => {
        btnSaveLog.disabled = false;
        pendingResumeLogId = null;
        alert('Failed to load the log entry to merge into.');
    };

    transaction.oncomplete = () => {
        btnSaveLog.disabled = false;
        pendingResumeLogId = null;

        isRunning = false;
        clearInterval(timerInterval);
        clearTimerState();
        liveTimer.textContent = "00:00:00";
        activeClientLabel.textContent = "";
        clientInput.value = "";
        clientInput.disabled = false;
        notesInput.value = "";

        for (const input of billableInputs) {
            input.checked = (input.value === '1');
        }

        updateTimerButtons('idle');
        liveTimer.classList.remove('running');

        arrivalTime = null;
        startMileage = null;
        arrivalMileage = null;
        travelMileage = null;
        isRemote = false;
        currentJobType = 'travel';

        renderLogs();
        syncAfterWrite();
    };

    transaction.onerror = () => {
        btnSaveLog.disabled = false;
        pendingResumeLogId = null;
        alert('Failed to merge the resumed session into the log entry.');
    };
}

btnSaveParts.addEventListener('click', () => {
    finalizeAndSaveLog(partsInput.value.trim());
});

btnSkipParts.addEventListener('click', () => {
    finalizeAndSaveLog("");
});

btnCancelStartMileage.addEventListener('click', () => {
    startMileageModal.classList.add('hidden');
});

btnSaveStartMileage.addEventListener('click', () => {
    const startValue = startMileageInput.value.trim();
    if (startValue && parseFloat(startValue) >= 0) {
        startMileage = parseFloat(startValue);
    } else {
        startMileage = null;
    }
    startMileageModal.classList.add('hidden');
    saveTimerState();
});

btnCancelArrivalMileage.addEventListener('click', () => {
    arrivalMileageModal.classList.add('hidden');
});

btnSaveArrivalMileage.addEventListener('click', () => {
    const arrivalValue = arrivalMileageInput.value.trim();
    if (arrivalValue && parseFloat(arrivalValue) >= 0) {
        arrivalMileage = parseFloat(arrivalValue);
        if (startMileage !== null && arrivalMileage !== null) {
            travelMileage = arrivalMileage - startMileage;
        }
    } else {
        arrivalMileage = null;
        travelMileage = null;
    }
    arrivalMileageModal.classList.add('hidden');
    saveTimerState();
});

btnClear.addEventListener('click', () => {
    clearConfirmModal.classList.remove('hidden');
});

btnCancelClear.addEventListener('click', () => {
    clearConfirmModal.classList.add('hidden');
});

btnConfirmClear.addEventListener('click', () => {
    if (!db) return;
    const transaction = db.transaction(["logs"], "readwrite");
    const store = transaction.objectStore("logs");
    const getAllRequest = store.getAll();

    getAllRequest.onsuccess = () => {
        const logs = getAllRequest.result;
        for (const log of logs) {
            // Never-synced rows have no remote copy; drop them outright rather
            // than accumulating soft-delete markers. Confirmed rows tombstone so
            // other devices learn about the deletion.
            if (log.wasSynced === false) {
                store.delete(log.id);
            } else {
                log._deleted = true;
                store.put(log);
            }
        }
    };
    transaction.oncomplete = () => {
        clearConfirmModal.classList.add('hidden');
        renderLogs();
        syncAfterWrite();
    };
    transaction.onerror = () => {
        alert("Failed to clear database logs.");
    };
});

const RECENT_LOGS_LIMIT = 50;

function renderLogs() {
    if (!db) return;
    const store = db.transaction(["logs"], "readonly").objectStore("logs");
    const request = store.getAll();

    request.onsuccess = () => {
        const logs = request.result.filter(log => !log._deleted).sort((a, b) => {
            return (logStartMs(b) || 0) - (logStartMs(a) || 0);
        });
        if (logs.length === 0) {
            logHistory.innerHTML = '<div class="empty-state">No logged hours found.</div>';
            btnClear.classList.add('hidden');
            if (isInvoicingMode) renderInvoicingMode();
            return;
        }

        btnClear.classList.remove('hidden');
        let html = "";
        logs.slice(0, RECENT_LOGS_LIMIT).forEach(log => {
            const isRemoteEntry = isRemoteLog(log);
            const startMsVal = logStartMs(log);
            const durMs = logDurationMs(log);
            html += '<div class="log-card">';
            html += '<div class="log-card-header">';
            html += '<div><h4 class="log-client-name">' + escapeHtml(log.client) + '</h4>';
            if (isRemoteEntry) {
                html += '<span class="remote-badge">Remote</span>';
            }
            html += '<p class="log-timestamp">' + escapeHtml(formatLogDateTime(startMsVal, log.startOffset)) + '</p></div>';
            html += '<span class="duration-pill">' + escapeHtml(formatDuration(durMs || 0)) + ' (' + escapeHtml(toDecimalHours(durMs)) + 'h)</span>';
            html += '</div>';

            if (!isRemoteEntry && log.travelDurationMs !== null && log.travelDurationMs !== undefined && log.onSiteDurationMs !== null && log.onSiteDurationMs !== undefined) {
                const travelDur = formatDuration(log.travelDurationMs);
                const onSiteDur = formatDuration(log.onSiteDurationMs);
                html += '<div class="log-travel-details">';
                html += '<span>Travel: ' + escapeHtml(travelDur) + '</span>';
                html += '<span>Client: ' + escapeHtml(onSiteDur) + '</span>';
                html += '</div>';
            }

            if (!isRemoteEntry && log.travelMileage !== null && log.travelMileage !== undefined) {
                html += '<div class="log-travel-details"><span>Travel Miles: ' + log.travelMileage + ' mi</span></div>';
            }

            const notesDisplay = (log.notes && log.notes.trim() !== '') ? '"' + escapeHtml(log.notes) + '"' : '<em style="color:var(--text-muted, #9ca3af);">No notes</em>';
            if (log.billableTime && log.billableTime !== '1') {
                const billableDisplay = log.billableTime === 'sales call' ? log.billableTime : log.billableTime + 'h';
                html += '<p class="log-notes"><strong>Billable:</strong> ' + escapeHtml(billableDisplay) + ' | ' + notesDisplay + '</p>';
            } else {
                html += '<p class="log-notes">' + notesDisplay + '</p>';
            }

            if (log.parts && log.parts.trim() !== '') {
                html += '<p class="log-notes" style="margin-top: 0.25rem;"><strong>Parts Used:</strong> ' + escapeHtml(log.parts) + '</p>';
            }
            html += '<div class="flex-row-gap" style="margin-top: 0.5rem;">';
            if (isRemoteEntry) {
                const disabledAttr = isRunning ? ' disabled' : '';
                const disabledTitle = isRunning ? ' title="A timer is already running"' : '';
                html += '<button class="btn-action start-remote" style="padding: 0.5rem 0.75rem; font-size: 0.875rem;" onclick="resumeTimer(' + log.id + ')"' + disabledAttr + disabledTitle + '>Resume</button>';
            }
            html += '<button class="btn-action start" style="padding: 0.5rem 0.75rem; font-size: 0.875rem;" onclick="editLog(' + log.id + ')">Edit</button>';
            html += '<button class="btn-action stop" style="padding: 0.5rem 0.75rem; font-size: 0.875rem;" onclick="deleteLog(' + log.id + ')">Delete</button>';
            html += '</div>';
            html += '</div>';
        });
        if (logs.length > RECENT_LOGS_LIMIT) {
            html += '<div class="recent-logs-note">Showing the latest ' + RECENT_LOGS_LIMIT + ' entries. Use Invoice Mode to view all entries.</div>';
        }
        logHistory.innerHTML = html;
        if (isInvoicingMode) renderInvoicingMode();
    };

    request.onerror = () => {
        logHistory.innerHTML = '<div class="empty-state">Failed to load logs.</div>';
    };
}

function setJobTypeEntryFields(jobType, arrivalInput, mileageInput) {
    const isTravel = (jobType === 'travel');
    const isRemote = (jobType === 'remote');
    arrivalInput.disabled = isRemote;
    mileageInput.disabled = !isTravel;
    if (isRemote) {
        arrivalInput.value = '';
        mileageInput.value = '';
    } else if (!isTravel) {
        mileageInput.value = '';
    }
}

for (const input of editJobTypeInputs) {
    input.addEventListener('change', () => {
        setJobTypeEntryFields(input.value, editArrivalTime, editMileage);
    });
}

for (const input of addJobTypeInputs) {
    input.addEventListener('change', () => {
        setJobTypeEntryFields(input.value, addArrivalTime, addMileage);
    });
}

// Edit log function
window.editLog = function(id) {
    const transaction = db.transaction(["logs"], "readwrite");
    const store = transaction.objectStore("logs");
    const request = store.get(id);

    request.onsuccess = () => {
        const log = request.result;
        if (!log) return;

        editingLogId = id;

        editClient.value = log.client;
        editNotes.value = log.notes;
        editParts.value = log.parts || '';
        editBillableTime.value = log.billableTime;
        editInvoiceNumber.value = log.invoiceNumber || '';

        const isRemoteVal = isRemoteLog(log);
        let jobType = 'travel';
        if (isRemoteVal) {
            jobType = 'remote';
        } else if (logArrivalMs(log) === null && (log.travelMileage === null || log.travelMileage === undefined)) {
            jobType = 'onsite';
        }

        for (const input of editJobTypeInputs) {
            input.checked = (input.value === jobType);
        }

        editMileage.value = (jobType === 'travel' && log.travelMileage !== null && log.travelMileage !== undefined) ? log.travelMileage : '';
        setJobTypeEntryFields(jobType, editArrivalTime, editMileage);

        const startMsVal = logStartMs(log);
        editStartTime.value = (startMsVal !== null) ? formatWallClockDateTimeLocal(startMsVal, log.startOffset) : '';

        const arrivalMsVal = logArrivalMs(log);
        editArrivalTime.value = (arrivalMsVal !== null) ? formatWallClockDateTimeLocal(arrivalMsVal, log.arrivalOffset) : '';

        const endMsVal = logEndMs(log);
        editEndTime.value = (endMsVal !== null) ? formatWallClockDateTimeLocal(endMsVal, log.endOffset) : '';

        editModal.classList.remove('hidden');
    };

    request.onerror = () => {
        alert('Failed to load the log entry for editing.');
    };
    transaction.onerror = () => {
        alert('Database error while loading log entry for editing.');
    };
};

// Delete log function
window.deleteLog = function(id) {
    pendingDeleteId = id;
    deleteConfirmModal.classList.remove('hidden');
};

btnCancelDelete.addEventListener('click', () => {
    pendingDeleteId = null;
    deleteConfirmModal.classList.add('hidden');
});

btnConfirmDelete.addEventListener('click', () => {
    if (pendingDeleteId === null || !db) {
        deleteConfirmModal.classList.add('hidden');
        return;
    }

    btnConfirmDelete.disabled = true;
    const transaction = db.transaction(["logs"], "readwrite");
    const store = transaction.objectStore("logs");

    const finish = () => {
        btnConfirmDelete.disabled = false;
        pendingDeleteId = null;
        deleteConfirmModal.classList.add('hidden');
        renderLogs();
        syncAfterWrite();
    };
    const fail = () => {
        btnConfirmDelete.disabled = false;
        deleteConfirmModal.classList.add('hidden');
        alert('Failed to delete log entry.');
    };

    const getRequest = store.get(pendingDeleteId);
    getRequest.onsuccess = () => {
        const log = getRequest.result;
        if (!log) {
            btnConfirmDelete.disabled = false;
            pendingDeleteId = null;
            deleteConfirmModal.classList.add('hidden');
            return;
        }
        // A row never confirmed by any server has no remote copy to tombstone,
        // so drop it outright instead of leaving a soft-delete marker behind
        // forever. Unknown (legacy) rows keep the safe tombstone path.
        if (log.wasSynced === false) {
            const delRequest = store.delete(log.id);
            delRequest.onsuccess = finish;
            delRequest.onerror = fail;
            return;
        }
        log._deleted = true;
        const putRequest = store.put(log);
        putRequest.onsuccess = finish;
        putRequest.onerror = fail;
    };
    getRequest.onerror = fail;
});

// Save edit
btnSaveEdit.addEventListener('click', () => {
    if (!editingLogId) return;

    const clientVal = editClient.value.trim();
    if (!clientVal || !editStartTime.value || !editEndTime.value) {
        alert("Client Name, Start Time, and End Time are required.");
        return;
    }

    let selectedJobType = 'travel';
    for (const input of editJobTypeInputs) {
        if (input.checked) { selectedJobType = input.value; break; }
    }

    const start = new Date(editStartTime.value);
    const end = new Date(editEndTime.value);
    const isRemoteEntry = (selectedJobType === 'remote');
    const arrival = editArrivalTime.value ? new Date(editArrivalTime.value) : null;

    if (isNaN(start.getTime()) || isNaN(end.getTime()) || (arrival && isNaN(arrival.getTime()))) {
        alert("One of the date/time fields is invalid.");
        return;
    }
    if (end <= start) {
        alert("End Time must be after Start Time.");
        return;
    }
    if (arrival && (arrival < start || arrival > end)) {
        alert("Arrival Time must be between Start Time and End Time.");
        return;
    }

    btnSaveEdit.disabled = true;

    const transaction = db.transaction(["logs"], "readwrite");
    const store = transaction.objectStore("logs");
    const request = store.get(editingLogId);

    request.onsuccess = () => {
        const log = request.result;
        if (!log) { btnSaveEdit.disabled = false; return; }

        let selectedBillableTime = editBillableTime.value ? editBillableTime.value : '1';

        log.client = clientVal;
        log.notes = editNotes.value.trim();
        log.parts = editParts.value ? editParts.value.trim() : '';
        log.billableTime = selectedBillableTime;
        log.invoiceNumber = editInvoiceNumber.value.trim();
        log.travelMileage = (selectedJobType === 'travel' && editMileage.value !== '') ? parseFloat(editMileage.value) : null;
        log.isRemote = isRemoteEntry;

        log.startMs = start.getTime();
        log.endMs = end.getTime();
        log.startOffset = offsetMinutesOf(start);
        log.endOffset = offsetMinutesOf(end);

        if (selectedJobType === 'remote') {
            log.arrivalMs = null;
            log.arrivalOffset = null;
            log.travelDurationMs = null;
            log.onSiteDurationMs = null;
            log.startMileage = null;
            log.arrivalMileage = null;
            log.travelMileage = null;
        } else if (arrival) {
            log.arrivalMs = arrival.getTime();
            log.arrivalOffset = offsetMinutesOf(arrival);
            log.travelDurationMs = arrival - start;
            log.onSiteDurationMs = end - arrival;
        } else {
            log.arrivalMs = null;
            log.arrivalOffset = null;
            log.travelDurationMs = null;
            log.onSiteDurationMs = null;
        }

        log.durationMs = end - start;
        markLogDirty(log);

        const putRequest = store.put(log);
        putRequest.onsuccess = () => {
            btnSaveEdit.disabled = false;
            editModal.classList.add('hidden');
            editingLogId = null;
            renderLogs();
            syncAfterWrite();
        };
        putRequest.onerror = () => {
            btnSaveEdit.disabled = false;
            alert('Failed to save changes. Please try again.');
        };
    };

    request.onerror = () => {
        btnSaveEdit.disabled = false;
        alert('Failed to load the log entry for editing.');
    };
});

btnCancelEdit.addEventListener('click', () => {
    editModal.classList.add('hidden');
    editingLogId = null;
});

// Add entry modal
btnAddEntry.addEventListener('click', () => {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const currentTime = now.toTimeString().slice(0, 8);

    addStartTime.value = today + 'T' + currentTime;
    addEndTime.value = today + 'T' + currentTime;
    addArrivalTime.value = '';
    addClient.value = '';
    addNotes.value = '';
    addParts.value = '';
    addBillableTime.value = '';
    addMileage.value = '';
    for (const input of addJobTypeInputs) {
        input.checked = (input.value === 'travel');
    }
    setJobTypeEntryFields('travel', addArrivalTime, addMileage);
    addEntryModal.classList.remove('hidden');
});

btnCancelAdd.addEventListener('click', () => {
    addEntryModal.classList.add('hidden');
});

btnSaveAdd.addEventListener('click', () => {
    const client = addClient.value.trim();
    const startTimeVal = addStartTime.value;
    const endTimeVal = addEndTime.value;
    const arrivalTimeVal = addArrivalTime.value;
    const notes = addNotes.value.trim();

    if (!client || !startTimeVal || !endTimeVal) {
        alert("Please fill in all required fields.");
        return;
    }

    let selectedJobType = 'travel';
    for (const input of addJobTypeInputs) {
        if (input.checked) { selectedJobType = input.value; break; }
    }

    let selectedBillableTime = addBillableTime.value || '1';

    const start = new Date(startTimeVal);
    const end = new Date(endTimeVal);
    const isRemoteEntry = (selectedJobType === 'remote');
    const hasTravel = (selectedJobType === 'travel');
    const arrival = hasTravel && arrivalTimeVal ? new Date(arrivalTimeVal) : null;

    if (isNaN(start.getTime()) || isNaN(end.getTime()) || (arrival && isNaN(arrival.getTime()))) {
        alert("One of the date/time fields is invalid.");
        return;
    }
    if (end <= start) {
        alert("End Time must be after Start Time.");
        return;
    }
    if (arrival && (arrival < start || arrival > end)) {
        alert("Arrival Time must be between Start Time and End Time.");
        return;
    }

    const durationMs = end - start;

    let travelDurationMs = null;
    let onSiteDurationMs = null;

    if (hasTravel && arrival) {
        travelDurationMs = arrival - start;
        onSiteDurationMs = end - arrival;
    }

    let selectedTravelMileage = null;
    if (hasTravel && addMileage.value.trim() !== '') {
        const mileageVal = parseFloat(addMileage.value);
        if (isNaN(mileageVal) || mileageVal < 0) {
            alert('Travel Miles must be a non-negative number.');
            return;
        }
        selectedTravelMileage = mileageVal;
    }

    const newLog = {
        client: client,
        startMs: start.getTime(),
        endMs: end.getTime(),
        arrivalMs: arrival ? arrival.getTime() : null,
        startOffset: offsetMinutesOf(start),
        endOffset: offsetMinutesOf(end),
        arrivalOffset: arrival ? offsetMinutesOf(arrival) : null,
        durationMs: durationMs,
        notes: notes,
        parts: addParts.value ? addParts.value.trim() : '',
        billableTime: selectedBillableTime,
        travelDurationMs: travelDurationMs,
        onSiteDurationMs: onSiteDurationMs,
        travelMileage: selectedTravelMileage,
        isRemote: isRemoteEntry,
        invoiceNumber: "",
        clientId: generateUuid(),
        updatedAt: Date.now(),
        lastSyncedUpdatedAt: null,
        wasSynced: false
    };

    btnSaveAdd.disabled = true;

    const transaction = db.transaction(["logs"], "readwrite");
    const store = transaction.objectStore("logs");
    store.add(newLog);

    transaction.oncomplete = () => {
        btnSaveAdd.disabled = false;
        addEntryModal.classList.add('hidden');
        renderLogs();
        syncAfterWrite();
    };

    transaction.onerror = () => {
        btnSaveAdd.disabled = false;
        alert('Failed to save the entry. Please try again.');
    };
});

btnCsv.addEventListener('click', () => {
    csvModal.classList.remove('hidden');
});

btnCsvExport.addEventListener('click', () => {
    csvModal.classList.add('hidden');
    exportToCSV();
});

btnCsvImport.addEventListener('click', () => {
    csvModal.classList.add('hidden');
    btnImportCsv.click();
});

btnOpenReport.addEventListener('click', () => {
    reportRangeModal.classList.remove('hidden');
});

// Helper function to parse duration string to milliseconds
function parseDurationToMs(durationStr) {
    if (!durationStr || durationStr.trim() === '') return null;
    const parts = durationStr.split(':');
    if (parts.length === 3) {
        const hrs = parseInt(parts[0], 10);
        const mins = parseInt(parts[1], 10);
        const secs = parseInt(parts[2], 10);
        return (hrs * 3600 + mins * 60 + secs) * 1000;
    }
    return null;
}

// Import CSV functionality
const btnImportCsv = document.getElementById('btnImportCsv');

btnImportCsv.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;

const reader = new FileReader();
reader.onload = function(e) {
    const content = e.target.result;
    const csvContent = content.replace(/\ufeff/, '');
    const lines = parseCsvLines(csvContent);

if (lines.length < 2) {
    alert('Invalid CSV file. File must have headers and at least one data row.');
    btnImportCsv.value = '';
    return;
}

    const headers = lines[0].split(',');
    const requiredHeaderCount = 22;

    if (headers.length !== requiredHeaderCount) {
        alert('Invalid CSV format. Expected ' + requiredHeaderCount + ' columns, found ' + headers.length + '.');
        btnImportCsv.value = '';
        return;
    }

const newLogs = [];
for (let i = 1; i < lines.length; i++) {
    const row = parseCsvRow(lines[i]);
    if (row.length >= 22) {
    const durationStr = row[5].replace(/^\"|\"$/g, '');
    const travelDurStr = row[6].replace(/^\"|\"$/g, '');
    const onSiteDurStr = row[7].replace(/^\"|\"$/g, '');

    const startIso = row[16] ? row[16].replace(/^\"|\"$/g, '') : '';
    const endIso = row[17] ? row[17].replace(/^\"|\"$/g, '') : '';
    const arrivalIso = row[18] ? row[18].replace(/^\"|\"$/g, '') : '';
    const updatedAtIso = row[20] ? row[20].replace(/^\"|\"$/g, '') : '';
    const clientIdValue = row[21] ? row[21].replace(/^\"|\"$/g, '') : '';

    const startMs = new Date(startIso).getTime();
    const endMs = new Date(endIso).getTime();
    const arrivalMs = arrivalIso ? new Date(arrivalIso).getTime() : NaN;
    const updatedAtMs = updatedAtIso ? new Date(updatedAtIso).getTime() : NaN;

    const startOffset = deriveOffsetMinutes(startIso, startMs);
    const endOffset = deriveOffsetMinutes(endIso, endMs);
    const arrivalOffset = deriveOffsetMinutes(arrivalIso, arrivalMs);

const log = {
        client: row[1].replace(/^\"|\"$/g, ''),
        startMs: isNaN(startMs) ? null : startMs,
        arrivalMs: isNaN(arrivalMs) ? null : arrivalMs,
        endMs: isNaN(endMs) ? null : endMs,
        startOffset: startOffset,
        arrivalOffset: arrivalOffset,
        endOffset: endOffset,
        durationMs: parseDurationToMs(durationStr),
        notes: row[14].replace(/^\"|\"$/g, ''),
        parts: row[15] ? row[15].replace(/^\"|\"$/g, '') : '',
        billableTime: row[9].replace(/^\"|\"$/g, '') || '1',
        travelDurationMs: parseDurationToMs(travelDurStr),
        onSiteDurationMs: parseDurationToMs(onSiteDurStr),
        startMileage: row[10] !== '' ? parseFloat(row[10]) : null,
        arrivalMileage: row[11] !== '' ? parseFloat(row[11]) : null,
        travelMileage: row[12] !== '' ? parseFloat(row[12]) : null,
         isRemote: row[13].replace(/^\"|\"$/g, '').toLowerCase() === 'true',
         invoiceNumber: row[19].replace(/^\"|\"$/g, ''),
         clientId: clientIdValue || generateUuid(),
         updatedAt: isNaN(updatedAtMs) ? null : updatedAtMs,
         lastSyncedUpdatedAt: null,
         wasSynced: false
    };
    newLogs.push(log);
    }
}

if (newLogs.length === 0) {
    alert('No valid entries found in CSV file.');
    btnImportCsv.value = '';
    return;
}

// Skip rows whose clientId already exists locally so re-importing this
// device's own export cannot violate the unique byClientId index and abort.
const existingClientIds = new Set();
const checkStore = db.transaction(["logs"], "readonly").objectStore("logs");
const cursorReq = checkStore.index("byClientId").openKeyCursor();
cursorReq.onsuccess = (evt) => {
    const cursor = evt.target.result;
    if (cursor) {
        existingClientIds.add(cursor.key);
        cursor.continue();
        return;
    }
    const toAdd = newLogs.filter(log => !log.clientId || !existingClientIds.has(log.clientId));
    if (toAdd.length === 0) {
        alert('All entries in this file already exist.');
        btnImportCsv.value = '';
        renderLogs();
        return;
    }
    const transaction = db.transaction(["logs"], "readwrite");
    const store = transaction.objectStore("logs");
    toAdd.forEach(log => store.add(log));

    transaction.oncomplete = () => {
        alert('Successfully imported ' + toAdd.length + ' entries.');
        btnImportCsv.value = '';
        renderLogs();
        syncAfterWrite();
    };

    transaction.onerror = () => {
        alert('Error importing CSV file.');
        btnImportCsv.value = '';
    };
};
cursorReq.onerror = () => {
    alert('Error reading local entries.');
    btnImportCsv.value = '';
};
};

reader.onerror = () => {
    alert('Error reading file.');
    btnImportCsv.value = '';
};

reader.readAsText(file);
});

function parseCsvLines(csvText) {
    const lines = [];
    let currentLine = '';
    let inQuotes = false;

    for (let i = 0; i < csvText.length; i++) {
        const char = csvText[i];
        if (char === '"') {
            inQuotes = !inQuotes;
            currentLine += char;
        } else if ((char === '\r' || char === '\n') && !inQuotes) {
            if (char === '\r' && csvText[i + 1] === '\n') {
                i++;
            }
            if (currentLine.trim() !== '') {
                lines.push(currentLine);
            }
            currentLine = '';
        } else {
            currentLine += char;
        }
    }
    if (currentLine.trim() !== '') {
        lines.push(currentLine);
    }
    return lines;
}

function parseCsvRow(row) {
    const result = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < row.length; i++) {
        const char = row[i];

        if (char === '"' && !inQuotes) {
            inQuotes = true;
        } else if (char === '"' && inQuotes) {
            if (row[i + 1] === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = false;
            }
        } else if (char === ',' && !inQuotes) {
            result.push(current);
            current = '';
        } else {
            current += char;
        }
    }
    result.push(current);
    return result;
}

btnCloseReport.addEventListener('click', () => {
    reportModal.classList.add('hidden');
});

let originalTitle = document.title;

const ROWS_PER_PAGE_ONSITE = 12;
const ROWS_PER_PAGE_REMOTE = 16;

function buildPrintArea() {
    const sections = reportContent.querySelectorAll('.report-section');
    if (sections.length === 0) {
        printArea.innerHTML = '';
        return;
    }

    // Multi-section approach: each section has a title and a table
    const firstTable = sections[0].querySelector('table.report-table');
    if (!firstTable) {
        printArea.innerHTML = '';
        return;
    }
    const thead = firstTable.querySelector('thead');
    const theadHtml = thead ? thead.outerHTML : '';

    let tablesHtml = '';
    let isFirstSection = true;

    sections.forEach((section) => {
        const titleEl = section.querySelector('.report-section-title');
        const titleHtml = titleEl ? titleEl.outerHTML : '';
        const rows = Array.from(section.querySelectorAll('table.report-table tbody tr'));
        if (rows.length === 0) return;

        const isRemoteSection = section.classList.contains('report-section-remote');
        const rowsPerPage = isRemoteSection ? ROWS_PER_PAGE_REMOTE : ROWS_PER_PAGE_ONSITE;

        for (let i = 0; i < rows.length; i += rowsPerPage) {
            const chunk = rows.slice(i, i + rowsPerPage);

            // Add title before the first page of each section
            if (i === 0 && titleHtml) {
                if (!isFirstSection) {
                    tablesHtml += '<div class="report-page-break"></div>';
                }
                tablesHtml += titleHtml;
                isFirstSection = false;
            }

            const pageBreak = i > 0 ? ' report-page-break' : '';
            tablesHtml += '<table class="report-table' + pageBreak + '">';
            tablesHtml += theadHtml + '<tbody>';
            chunk.forEach(row => { tablesHtml += row.outerHTML; });
            tablesHtml += '</tbody></table>';
        }
    });

    printArea.innerHTML = '<div class="print-report-title">Billing Summary</div>' + tablesHtml;
    const summaryDiv = reportContent.querySelector('.report-summary-container');
    if (summaryDiv) {
        printArea.innerHTML += summaryDiv.outerHTML;
    }
}

function setPrintTitle() {
    originalTitle = document.title;
    const todayStr = new Date().toISOString().slice(0, 10);
    document.title = "billing-report-" + todayStr;
}

function restorePrintTitle() {
    document.title = originalTitle || "Time Tracker";
}

window.addEventListener('beforeprint', () => {
    if (reportModal && !reportModal.classList.contains('hidden')) {
        setPrintTitle();
        buildPrintArea();
    }
});

window.addEventListener('afterprint', () => {
    restorePrintTitle();
    printArea.innerHTML = '';
});

btnPrintReportAction.addEventListener('click', () => {
    if (!reportModal.classList.contains('hidden')) {
        setPrintTitle();
        buildPrintArea();
    }
    setTimeout(() => {
        window.print();
    }, 100);
});

function exportToCSV() {
    if (!db) return;
    const store = db.transaction(["logs"], "readonly").objectStore("logs");
    const request = store.getAll();

    request.onsuccess = function(e) {
        const logs = e.target.result.filter(log => !log._deleted);
        if (logs.length === 0) {
            alert("There is no data recorded to export.");
            return;
        }

        const headers = ["ID", "Client", "Start Time", "Arrival Time", "End Time", "Total Duration", "Travel Duration", "On-Site Duration", "Decimal Hours", "Billable Time", "Start Mileage", "Arrival Mileage", "Travel Miles", "Remote", "Notes", "Parts Used", "Start ISO", "End ISO", "Arrival ISO", "Invoice Number", "Updated At", "Client ID"];
        const csvRows = [headers.join(",")];

        const mi = (v) => (v !== null && v !== undefined) ? v : "";

        logs.forEach(log => {
            const startMsVal = logStartMs(log);
            const endMsVal = logEndMs(log);
            const arrivalMsVal = logArrivalMs(log);
            const durMs = logDurationMs(log);
            const row = [
                log.id,
                '"' + log.client.replace(/"/g, '""') + '"',
                '"' + formatLogDateTime(startMsVal, log.startOffset) + '"',
                '"' + (arrivalMsVal !== null ? formatLogTime(arrivalMsVal, log.arrivalOffset) : "") + '"',
                '"' + formatLogDateTime(endMsVal, log.endOffset) + '"',
                '"' + (durMs !== null && durMs !== undefined ? formatDuration(durMs) : "") + '"',
                '"' + (log.travelDurationMs !== null && log.travelDurationMs !== undefined ? formatDuration(log.travelDurationMs) : "") + '"',
                '"' + (log.onSiteDurationMs !== null && log.onSiteDurationMs !== undefined ? formatDuration(log.onSiteDurationMs) : "") + '"',
                toDecimalHours(durMs),
                '"' + (log.billableTime || "") + '"',
                mi(log.startMileage),
                mi(log.arrivalMileage),
                mi(log.travelMileage),
                isRemoteLog(log) ? "true" : "false",
                formatNotesForCsv(log.notes),
                formatNotesForCsv(log.parts || ""),
                toIsoWithOffset(startMsVal, log.startOffset),
                toIsoWithOffset(endMsVal, log.endOffset),
                toIsoWithOffset(arrivalMsVal, log.arrivalOffset),
                log.invoiceNumber || "",
                (log.updatedAt !== null && log.updatedAt !== undefined) ? new Date(log.updatedAt).toISOString() : "",
                log.clientId || ""
            ];
            csvRows.push(row.join(","));
        });

        const csvString = csvRows.join("\r\n");
        const bom = '\ufeff';
        const blob = new Blob([bom + csvString], { type: 'text/csv;charset=utf-8;' });
        const link = document.createElement("a");
        const url = URL.createObjectURL(blob);
        link.setAttribute("href", url);
        link.setAttribute("download", "billing_export_" + new Date().toISOString().slice(0,10) + ".csv");
        link.style.visibility = 'hidden';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
    };

    request.onerror = () => {
        alert('Failed to read logs for export.');
    };
}

// Emit the raw text verbatim (escaped) so whitespace/newlines survive a
// CSV export -> import round-trip. The header says Notes/Parts Used are
// human-readable, but the import reads them straight back into the stored
// fields, so no reformatting or trimming may happen here. Only the quoting
// and double-quote escaping that CSV requires.
function formatNotesForCsv(text) {
    if (text === undefined || text === null) return '""';
    const value = String(text);
    return '"' + value.replace(/"/g, '""') + '"';
}

function formatNotesDisplay(notes) {
    if (!notes || notes.trim() === '') return '&mdash;';
    return notes.trim().split(/\r?\n/).map((line) => {
        const sentences = line.split(/(?<=[.!?])\s+/).filter((s) => s.trim() !== '');
        return sentences.map((s) => escapeHtml(s.trim())).join('<br>');
    }).join('<br>');
}

btnCancelReportRange.addEventListener('click', () => {
    reportRangeModal.classList.add('hidden');
    for (const input of reportRangeInputs) {
        input.checked = false;
    }
    reportRangeInputs[0].checked = true;
    customRangeInputs.style.display = 'none';
    reportStartDate.value = '';
    reportEndDate.value = '';
});

for (const input of reportRangeInputs) {
    input.addEventListener('change', () => {
        if (input.value === 'custom') {
            customRangeInputs.style.display = 'flex';
            const today = new Date().toISOString().split('T')[0];
            reportStartDate.value = today;
            reportEndDate.value = today;
        } else {
            customRangeInputs.style.display = 'none';
            reportStartDate.value = '';
            reportEndDate.value = '';
        }
    });
}

btnGenerateReport.addEventListener('click', () => {
    let selectedRange = 'day';
    for (const input of reportRangeInputs) {
        if (input.checked) {
            selectedRange = input.value;
            break;
        }
    }

    let startDate = new Date();
    let endDate = new Date();

    if (selectedRange === 'day') {
        startDate.setHours(0, 0, 0, 0);
        endDate.setHours(23, 59, 59, 999);
    } else if (selectedRange === 'week') {
        const today = new Date();
        const dayOfWeek = today.getDay();
        const daysSinceMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
        const thisMonday = new Date(today);
        thisMonday.setDate(today.getDate() - daysSinceMonday);
        startDate = new Date(thisMonday);
        startDate.setDate(thisMonday.getDate() - 7);
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(startDate);
        endDate.setDate(startDate.getDate() + 4);
        endDate.setHours(23, 59, 59, 999);
    } else if (selectedRange === 'custom') {
        const startVal = reportStartDate.value;
        const endVal = reportEndDate.value;
        if (!startVal || !endVal) {
            alert('Please select both start and end dates.');
            return;
        }
        startDate = new Date(startVal);
        endDate = new Date(endVal);
        endDate.setHours(23, 59, 59, 999);
        if (startDate > endDate) {
            alert('Start date cannot be after end date.');
            return;
        }
    }

    generateReportForDateRange(startDate, endDate);
    reportRangeModal.classList.add('hidden');
});

/* ==================== ITFlow Integration ==================== */

function itflowDateIso(log) {
    const wc = wallClockMs(logStartMs(log), log.startOffset);
    if (wc === null) return '';
    return new Date(wc).toISOString().split('T')[0];
}

function itflowRangeLabel() {
    const toLocal = d => {
        if (!(d instanceof Date) || isNaN(d)) return '';
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    };
    const a = toLocal(currentReportRange.start);
    const b = toLocal(currentReportRange.end);
    return (a && b) ? `Support ${a} to ${b}` : 'Support';
}

function itflowTodayIso() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

btnItflowSettingsDropdown.addEventListener('click', () => {
    userDropdown.classList.add('hidden');
    itflowBridgeUrl.value = localStorage.getItem('itflowBridgeUrl') || '';
    itflowBridgeToken.value = localStorage.getItem('itflowBridgeToken') || '';
    itflowSettingsModal.classList.remove('hidden');
});

btnCloseItflowSettings.addEventListener('click', () => {
    itflowSettingsModal.classList.add('hidden');
});

btnSaveItflowSettings.addEventListener('click', () => {
    const url = itflowBridgeUrl.value.trim();
    const token = itflowBridgeToken.value.trim();
    if (url) {
        localStorage.setItem('itflowBridgeUrl', url);
    } else {
        localStorage.removeItem('itflowBridgeUrl');
    }
    if (token) {
        localStorage.setItem('itflowBridgeToken', token);
    } else {
        localStorage.removeItem('itflowBridgeToken');
    }
    itflowSettingsModal.classList.add('hidden');
    alert('ITFlow settings saved.');
});

btnPushToItflow.addEventListener('click', async () => {
    const bridgeUrl = localStorage.getItem('itflowBridgeUrl');
    if (!bridgeUrl) {
        alert('Set the ITFlow bridge URL first (User > ITFlow Settings).');
        return;
    }
    if (!currentReportLogs.length) {
        alert('Generate a report first, then push it to ITFlow.');
        return;
    }

    const bridgeToken = localStorage.getItem('itflowBridgeToken') || '';

    const groups = new Map();
    currentReportLogs.forEach(log => {
        const key = (log.client || '').trim() || 'Unassigned';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(log);
    });

    const originalLabel = btnPushToItflow.textContent;
    btnPushToItflow.disabled = true;
    btnPushToItflow.textContent = 'Pushing...';

    const results = [];
    try {
        for (const [client, logs] of groups) {
            const entries = logs.map(log => {
                const hours = parseFloat(getBillableDisplay(log));
                return {
                    date: itflowDateIso(log),
                    hours: isNaN(hours) ? 0 : hours,
                    start: formatLogTime(logStartMs(log), log.startOffset),
                    end: formatLogTime(logEndMs(log), log.endOffset),
                    notes: log.notes || '',
                    remote: isRemoteLog(log)
                };
            }).filter(entry => entry.hours > 0 && entry.date);

            if (!entries.length) {
                results.push({ client, ok: false, message: 'no billable hours' });
                continue;
            }

            const payload = {
                client,
                date: itflowTodayIso(),
                scope: itflowRangeLabel(),
                entries
            };

            let response = null;
            let data = null;
            try {
                response = await fetch(bridgeUrl, {
                    method: 'POST',
                    headers: Object.assign(
                        { 'Content-Type': 'application/json' },
                        bridgeToken ? { 'X-Bridge-Token': bridgeToken } : {}
                    ),
                    body: JSON.stringify(payload)
                });
                data = await response.json().catch(() => null);
            } catch (e) {
                results.push({ client, ok: false, message: 'network error' });
                continue;
            }

            if (response.ok && data && data.success) {
                results.push({ client, ok: true, invoiceId: data.invoice_id });
            } else {
                const message = (data && (data.error || data.message)) || ('HTTP ' + response.status);
                results.push({ client, ok: false, message });
            }
        }
    } finally {
        btnPushToItflow.disabled = false;
        btnPushToItflow.textContent = originalLabel;
    }

    const okCount = results.filter(r => r.ok).length;
    const lines = results.map(r => r.ok
        ? `\u2713 ${r.client} \u2192 invoice #${r.invoiceId}`
        : `\u2717 ${r.client}: ${r.message}`);
    alert(`Pushed ${okCount}/${results.length} client invoice(s) to ITFlow:\n\n` + lines.join('\n'));
});

// Helper function to build a report table for a set of logs (no Remote column)
function buildReportTable(logs, hasMileage) {
    let tableHtml = '<table class="report-table">';
    if (hasMileage) {
        tableHtml += '<thead><tr><th style="width: 15%;">Date</th><th style="width: 20%;">Client</th><th style="width: 15%;">Invoice #</th><th style="width: 28%;">Timeline</th><th style="width: 12%;">Billable Time</th><th style="width: 10%;">Mileage</th></tr></thead>';
    } else {
        tableHtml += '<thead><tr><th style="width: 15%;">Date</th><th style="width: 30%;">Client</th><th style="width: 15%;">Invoice #</th><th style="width: 28%;">Timeline</th><th style="width: 12%;">Billable Time</th></tr></thead>';
    }
    tableHtml += '<tbody>';

    logs.forEach(log => {
        const startMsVal = logStartMs(log);
        const endMsVal = logEndMs(log);
        const arrivalMsVal = logArrivalMs(log);
        const dateOnly = formatLogDate(startMsVal, log.startOffset);
        const startTimeStr = formatLogTime(startMsVal, log.startOffset);
        const endTimeStr = formatLogTime(endMsVal, log.endOffset);
        const isRemote = isRemoteLog(log);

        let timelineHtml = "";
        let breakdownHtml = "";

        let billableDecimal;
        if (log.billableTime && log.billableTime !== '1') {
            billableDecimal = log.billableTime;
        } else {
            billableDecimal = formatBillableTime(isRemote ? null : log.travelDurationMs, isRemote ? null : log.onSiteDurationMs, logDurationMs(log));
        }

        if (!isRemote && log.travelDurationMs !== null && log.travelDurationMs !== undefined && log.onSiteDurationMs !== null && log.onSiteDurationMs !== undefined && arrivalMsVal !== null) {
            timelineHtml = 'Start: ' + escapeHtml(startTimeStr) + '<br>Arrived: ' + escapeHtml(formatLogTime(arrivalMsVal, log.arrivalOffset)) + '<br>End: ' + escapeHtml(endTimeStr);
            breakdownHtml = escapeHtml(billableDecimal);
        } else {
            timelineHtml = 'Start: ' + escapeHtml(startTimeStr) + '<br>End: ' + escapeHtml(endTimeStr);
            breakdownHtml = escapeHtml(billableDecimal);
        }

        tableHtml += '<tr>';
        tableHtml += '<td>' + escapeHtml(dateOnly) + '</td>';
        tableHtml += '<td><strong>' + escapeHtml(log.client) + '</strong></td>';
        tableHtml += '<td style="font-size: 0.8rem; color: var(--text-muted);">' + escapeHtml(log.invoiceNumber || '-') + '</td>';
        tableHtml += '<td style="font-size: 0.8rem; color: var(--text-muted); line-height: 1.3;">' + timelineHtml + '</td>';
        tableHtml += '<td style="font-family: monospace; font-size: 0.85rem; line-height: 1.3;">' + breakdownHtml + '</td>';
        if (hasMileage) {
            tableHtml += '<td>' + ((log.travelMileage !== null && log.travelMileage !== undefined) ? log.travelMileage + ' mi' : '-') + '</td>';
        }
        tableHtml += '</tr>';
    });

    tableHtml += '</tbody></table>';
    return tableHtml;
}

function generateReportForDateRange(startDate, endDate) {
    if (!db) return;
    const store = db.transaction(["logs"], "readonly").objectStore("logs");
    const request = store.getAll();

    request.onsuccess = function(e) {
        const logs = e.target.result.filter(log => !log._deleted);

        const startKey = Date.UTC(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
        const endKey = Date.UTC(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
        const filteredLogs = logs.filter(log => {
            const wc = wallClockMs(logStartMs(log), log.startOffset);
            if (wc === null) return false;
            const d = new Date(wc);
            const key = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
            return key >= startKey && key <= endKey;
        });

        if (filteredLogs.length === 0) {
            alert('No data found for the selected date range.');
            return;
        }

        filteredLogs.sort((a, b) => logStartMs(a) - logStartMs(b));

        currentReportLogs = filteredLogs;
        currentReportRange = { start: startDate, end: endDate };

        // Split into on-site/travel and remote groups
        const onSiteLogs = filteredLogs.filter(log => !isRemoteLog(log));
        const remoteLogs = filteredLogs.filter(log => isRemoteLog(log));

        // Determine if any non-remote log has mileage (shared column structure)
        const hasMileage = onSiteLogs.some(log => log.travelMileage !== null && log.travelMileage !== undefined);

        let totalBillableHours = 0;
        let totalMileageSum = 0;
        const totalEntriesCount = filteredLogs.length;
        const totalRemoteCount = remoteLogs.length;

        filteredLogs.forEach(log => {
            const isRemote = isRemoteLog(log);

            let billableDecimal;
            if (log.billableTime && log.billableTime !== '1') {
                billableDecimal = log.billableTime;
            } else {
                billableDecimal = formatBillableTime(isRemote ? null : log.travelDurationMs, isRemote ? null : log.onSiteDurationMs, logDurationMs(log));
            }

            const parsedVal = parseFloat(billableDecimal);
            if (!isNaN(parsedVal)) {
                totalBillableHours += parsedVal;
            }

            if (!isRemote && log.travelMileage !== null && log.travelMileage !== undefined) {
                totalMileageSum += log.travelMileage;
            }
        });

        let reportHtml = '';

        // On-Site Jobs section
        if (onSiteLogs.length > 0) {
            reportHtml += '<div class="report-section">';
            reportHtml += '<h3 class="report-section-title">On-Site Jobs (' + onSiteLogs.length + ')</h3>';
            reportHtml += buildReportTable(onSiteLogs, hasMileage);
            reportHtml += '</div>';
        }

        // Remote Jobs section (starts on a new page in print)
        if (remoteLogs.length > 0) {
            reportHtml += '<div class="report-section report-section-remote">';
            reportHtml += '<h3 class="report-section-title">Remote Jobs (' + remoteLogs.length + ')</h3>';
            reportHtml += buildReportTable(remoteLogs, hasMileage);
            reportHtml += '</div>';
        }

        // Combined summary
        let summaryHtml = '<div class="report-summary-container">';
        summaryHtml += '<div><strong>Total Jobs:</strong> ' + totalEntriesCount + ' (' + totalRemoteCount + ' Remote)</div>';
        summaryHtml += '<div><strong>Total Billable Hours:</strong> ' + totalBillableHours.toFixed(2) + 'h</div>';
        if (hasMileage) {
            summaryHtml += '<div><strong>Total Mileage:</strong> ' + totalMileageSum.toFixed(1) + ' mi</div>';
        }
        summaryHtml += '</div>';

        reportContent.innerHTML = reportHtml + summaryHtml;

        reportModal.classList.remove('hidden');
    };

    request.onerror = () => {
        alert('Failed to load logs for the report.');
    };
}

function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}

// --- Cloud Sync (Offline-First Backup) ---

const API_BASE = 'https://time-tracker.alexs-cas.workers.dev';

function isAuthenticated() {
    return !!localStorage.getItem('authToken');
}

function getAuthHeaders() {
    const token = localStorage.getItem('authToken');
    return {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
    };
}

function getLastSyncTime() {
    const ts = localStorage.getItem('lastSyncTime');
    return ts ? parseInt(ts, 10) : 0;
}

function setLastSyncTime(ts) {
    localStorage.setItem('lastSyncTime', ts.toString());
}

async function pushLocalChanges() {
    if (!isAuthenticated() || !db) return { success: false, error: 'Not authenticated' };
    try {
        const store = db.transaction(['logs'], 'readonly').objectStore('logs');
        const request = store.getAll();
        const allLogs = await new Promise((resolve, reject) => {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });

        // Snapshot per-log updatedAt at the moment we read the logs to push. This is the
        // value the push payload actually contained; we'll write the server-confirmed
        // updatedAt into lastSyncedUpdatedAt after the ack, but only if the local value
        // hasn't changed in the meantime. Otherwise a concurrent local edit would be
        // silently marked as already-synced.
        const pushedUpdatedAtByClientId = new Map();
        const localIdByClientId = new Map();
        for (const log of allLogs) {
            if (log.clientId) {
                pushedUpdatedAtByClientId.set(log.clientId, log.updatedAt);
                localIdByClientId.set(log.clientId, log.id);
            }
        }

        // Only push rows whose local updatedAt is strictly newer than what the server
        // last confirmed. This skips the no-op re-pushes that previously caused the
        // "server had newer data" log on every sync. Rows without a clientId are
        // skipped (they can't be addressed by the server) — the schema-upgrade full
        // pull resolves them.
        const logsToPush = allLogs.filter(log => {
            if (log._deleted) return true;
            if (!log.clientId) return false;
            if (log.id === undefined || log.id === null) return true;
            if (log.lastSyncedUpdatedAt === null || log.lastSyncedUpdatedAt === undefined) return true;
            return log.updatedAt > log.lastSyncedUpdatedAt;
        });

        if (logsToPush.length === 0) {
            // No local changes to push. Do NOT advance the pull cursor to
            // Date.now(): that would leap past rows another device just created,
            // and the incremental pull would skip them. The pull seals its own
            // cursor from the server's response (serverTime / received rows).
            return { success: true, upserted: [], errors: [] };
        }

        console.log('syncToCloud: pushing', logsToPush.length, 'of', allLogs.length, 'logs to server');
        // Split into bounded batches so a large initial push doesn't exceed the
        // server's per-request cap (413) or the Worker CPU budget.
        const MAX_PUSH_BATCH = 250;
        const batches = [];
        for (let i = 0; i < logsToPush.length; i += MAX_PUSH_BATCH) {
            batches.push(logsToPush.slice(i, i + MAX_PUSH_BATCH));
        }

        const allUpserted = [];
        const allErrors = [];
        const allServerTombstones = [];
        for (const batch of batches) {
            const response = await fetch(`${API_BASE}/api/sync`, {
                method: 'POST',
                headers: getAuthHeaders(),
                body: JSON.stringify({ logs: batch })
            });
            if (!response.ok) {
                const error = await response.json().catch(() => ({}));
                console.error('syncToCloud failed:', error);
                if (response.status === 401) {
                    localStorage.removeItem('authToken');
                    localStorage.removeItem('userId');
                    localStorage.removeItem('userEmail');
                    localStorage.removeItem('lastSyncTime');
                    syncStatusEl.classList.add('hidden');
                    alert('Your session has expired. Please log in again.');
                    showAuthModal();
                }
                return { success: false, error: error.error || 'Sync failed', upserted: allUpserted };
            }
            const batchResult = await response.json();
            allUpserted.push(...(batchResult.upserted || []));
            allErrors.push(...(batchResult.errors || []));
            allServerTombstones.push(...(batchResult.serverTombstones || []));
        }

        // A per-item server error must not abort ack processing: the rows that did
        // succeed still need lastSyncedUpdatedAt stamped, otherwise they are
        // re-pushed on every subsequent sync and a single deterministic failure
        // permanently wedges push sync. Process the acks below, then report the
        // error state.
        const hadErrors = allErrors.length > 0;
        if (hadErrors) {
            console.error('syncToCloud: server reported errors:', allErrors);
            updateSyncStatus('error');
            syncStatusEl.title = 'Sync errors: ' + allErrors.map(e => e.error || e).join('; ');
        }

        // Do NOT advance the pull cursor here. The push's serverTime is captured
        // after the upserts, so sealing to it could leapfrog a row another device
        // accepted concurrently (server_updated_at <= that serverTime). The pull
        // step seals the cursor from its own server-time snapshot instead.

        // Update local logs with server's confirmed updatedAt and record it as the
        // lastSyncedUpdatedAt so the next sync skips re-pushing these rows. We only
        // touch rows that the server actually wrote (action 'updated' or 'created' or
        // 'deleted'); rows the server rejected (action 'conflict') keep their existing
        // lastSyncedUpdatedAt so a future local edit will still be pushed.
        //
        // Race protection: only update lastSyncedUpdatedAt if the local updatedAt is
        // still the value we pushed (stored in pushedUpdatedAtByClientId). If a
        // concurrent local edit happened during the round-trip, local updatedAt is now
        // greater than what we pushed, and we must NOT mark it as synced.
        const upsertedConfirmed = allUpserted.filter(u => u.updatedAt && (u.action === 'updated' || u.action === 'created' || u.action === 'deleted'));
        if (upsertedConfirmed.length > 0 && db) {
            const tx = db.transaction(['logs'], 'readwrite');
            const store = tx.objectStore('logs');
            const clientIndex = store.index('byClientId');
            for (const u of upsertedConfirmed) {
                const getReq = clientIndex.get(u.clientId);
                getReq.onsuccess = () => {
                    const log = getReq.result;
                    if (!log) return;
                    // Skip tombstones that have already been hard-deleted locally.
                    if (u.action === 'deleted' && !log._deleted) {
                        // Server confirmed a delete we didn't request. This shouldn't
                        // happen via /api/sync POST — server tombstones come back in
                        // serverTombstones. Treat defensively: do nothing.
                        return;
                    }
                    // D1 returns updated_at as a UTC 'YYYY-MM-DD HH:MM:SS.SSS'
                    // string. Append 'Z' so it parses as UTC, not local time
                    // (otherwise the resulting epoch ms is offset by the local
                    // timezone, which then leaks into lastSyncedUpdatedAt and
                    // suppresses the next legitimate push).
                    const serverUpdatedAtMs = new Date(String(u.updatedAt).replace(' ', 'T') + 'Z').getTime();
                    // Only adopt the server timestamp if no concurrent local edit
                    // landed during the round-trip.
                    const pushedAt = pushedUpdatedAtByClientId.get(u.clientId);
                    if (pushedAt !== undefined && log.updatedAt !== pushedAt) {
                        // Local edited during the push. Do not mark as synced; the next
                        // sync will pick it up because updatedAt > lastSyncedUpdatedAt.
                        return;
                    }
                    if (u.action !== 'deleted') {
                        log.updatedAt = serverUpdatedAtMs;
                    }
                    log.lastSyncedUpdatedAt = serverUpdatedAtMs;
                    if (u.action !== 'deleted') {
                        log.wasSynced = true;
                    }
                    store.put(log);
                };
            }
        }

        // Hard-delete locally any entries the server confirmed as deleted via our
        // push. The local ids come from the snapshot read at the top of the push,
        // so no per-row index lookups (and no awaits) are needed.
        const deletedClientIds = allUpserted
            .filter(u => u.action === 'deleted')
            .map(u => u.clientId);
        if (deletedClientIds.length > 0 && db) {
            const tx = db.transaction(['logs'], 'readwrite');
            const store = tx.objectStore('logs');
            for (const clientId of deletedClientIds) {
                const localId = localIdByClientId.get(clientId);
                if (localId !== undefined) store.delete(localId);
            }
        }

        // Apply server tombstones: entries that were deleted on another device
        // but still exist locally because this device hadn't synced yet.
        // Hard-delete them locally. Marking them _deleted here used to make the
        // next push echo the tombstone back to the server, which bumped
        // server_updated_at and forced every other device to re-pull it.
        // All requests are issued synchronously from the snapshot map — no
        // await inside the transaction, which can auto-commit and throw
        // TransactionInactiveError in WebKit.
        const tombstones = allServerTombstones;
        if (tombstones.length > 0 && db) {
            const tx2 = db.transaction(['logs'], 'readwrite');
            const store2 = tx2.objectStore('logs');
            for (const tombstone of tombstones) {
                const localId = localIdByClientId.get(tombstone.clientId);
                if (localId !== undefined) store2.delete(localId);
            }
            console.log('syncToCloud: applied', tombstones.length, 'server tombstones locally');
        }

        // Handle conflicts - log entries where server had newer data
        const conflicts = allUpserted.filter(u => u.action === 'conflict');
        if (conflicts.length > 0) {
            console.log('syncToCloud: server had newer data for', conflicts.length, 'entries (conflicts)');
        }

        if (hadErrors) {
            return { success: false, error: allErrors, upserted: allUpserted };
        }
        return { success: true, upserted: allUpserted, errors: allErrors };
    } catch (error) {
        console.error('syncToCloud error:', error);
        return { success: false, error: error.message };
    }
}

// Single-flight guard: concurrent pushes (e.g. a debounced syncAfterWrite
// overlapping a manual performSync, or a burst of rapid edits before debouncing)
// would race each other and double-write the same rows. Callers share one
// in-flight push instead.
let syncPushInFlight = null;

function syncToCloud() {
    if (syncPushInFlight) return syncPushInFlight;
    syncPushInFlight = pushLocalChanges().finally(() => {
        syncPushInFlight = null;
    });
    return syncPushInFlight;
}

async function syncFromCloud(forceFullPull) {
    if (!isAuthenticated() || !db) return { success: false, error: 'Not authenticated' };
    try {
        // A forced full pull (since=0) re-serves every server row so rows that a
        // previous cursor skipped — late-arriving rows whose client timestamp
        // predated the cursor — are recovered once after the cursor protocol
        // change. The cursor is then sealed normally.
        const since = forceFullPull ? 0 : getLastSyncTime();
        const response = await fetch(`${API_BASE}/api/sync?since=${since}`, {
            headers: getAuthHeaders()
        });
        if (!response.ok) {
            const error = await response.json();
            console.error('syncFromCloud failed:', error);
            if (response.status === 401) {
                localStorage.removeItem('authToken');
                localStorage.removeItem('userId');
                localStorage.removeItem('userEmail');
                localStorage.removeItem('lastSyncTime');
                syncStatusEl.classList.add('hidden');
                alert('Your session has expired. Please log in again.');
                showAuthModal();
            }
            return { success: false, error: error.error || 'Fetch failed' };
        }
        const data = await response.json();
        const serverLogs = data.logs || [];
        console.log('syncFromCloud: received', serverLogs.length, 'logs from server');

        // Capture the raw server cursor timestamps BEFORE the processing loop
        // below mutates each log object (it deletes server_updated_at after
        // parsing). The pull cursor partitions on server_updated_at, a
        // server-assigned stamp that is monotonic with accept order, so a row
        // that arrived late with an older client-authored updated_at cannot be
        // skipped. Sealing the cursor past each received row guarantees the
        // strict `> since` filter excludes it on the next pull.
        let newestReceivedMs = 0;
        for (const log of serverLogs) {
            if (log.server_updated_at) {
                const ms = new Date(String(log.server_updated_at).replace(' ', 'T') + 'Z').getTime();
                if (!isNaN(ms) && ms > newestReceivedMs) newestReceivedMs = ms;
            }
        }

        if (serverLogs.length > 0 && db) {
            const tx = db.transaction(['logs'], 'readwrite');
            const store = tx.objectStore('logs');
            const clientIndex = store.index('byClientId');
            // Await the transaction once, from outside it. Every read and write is
            // issued synchronously from a single getAll callback — no await inside
            // the transaction, which can auto-commit and throw
            // TransactionInactiveError in WebKit. It also gives one consistent
            // in-transaction snapshot for conflict resolution.
            const txDone = new Promise((resolve, reject) => {
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(tx.error || new Error('Sync pull transaction aborted'));
                tx.onerror = () => reject(tx.error || new Error('Sync pull transaction failed'));
            });

            const allLocalReq = clientIndex.getAll();
            allLocalReq.onsuccess = () => {
                const localByClientId = new Map();
                for (const row of allLocalReq.result) {
                    if (row.clientId) localByClientId.set(row.clientId, row);
                }

                for (const serverRow of serverLogs) {
                    // Normalize server-side fields to local names.
                    // client_id is the stable cross-device identity for this log,
                    // and invoice_number is stored snake_case in D1 but camelCase
                    // (invoiceNumber) in IndexedDB. Without this mapping a pulled
                    // row keeps BOTH keys, and a later push sends invoiceNumber
                    // (possibly stale/empty) which overwrites the server value.
                    if (serverRow.client_id) {
                        serverRow.clientId = serverRow.client_id;
                    }
                    delete serverRow.client_id;
                    if (serverRow.invoice_number !== undefined) {
                        serverRow.invoiceNumber = serverRow.invoice_number ?? '';
                    }
                    delete serverRow.invoice_number;
                    // Normalize server-side updated_at (a 'YYYY-MM-DD HH:MM:SS.SSS'
                    // UTC string) to a Unix epoch ms number. D1 stores DATETIME
                    // values as UTC (the worker writes them via toISOString()),
                    // so we must append 'Z' before parsing — otherwise
                    // new Date() interprets the string as local time and
                    // produces a value offset by the local timezone, which
                    // then gets stored as lastSyncedUpdatedAt and incorrectly
                    // suppresses the next legitimate push.
                    if (serverRow.updated_at) {
                        const serverUpdatedAtMs = new Date(String(serverRow.updated_at).replace(' ', 'T') + 'Z').getTime();
                        if (typeof serverRow.updatedAt !== 'number' || serverRow.updatedAt !== serverUpdatedAtMs) {
                            serverRow.updatedAt = serverUpdatedAtMs;
                        }
                    }
                    delete serverRow.updated_at;
                    // server_updated_at is the server's cursor stamp, not local
                    // content; it was already consumed above for cursor sealing.
                    delete serverRow.server_updated_at;

                    const local = localByClientId.get(serverRow.clientId) || null;

                    if (serverRow.deleted_at) {
                        // Server has tombstoned this row — hard-delete the local
                        // copy. Keeping a _deleted marker here would make the next
                        // push echo the tombstone back to the server, bumping
                        // server_updated_at and forcing other devices to re-pull it.
                        // Never create a phantom row keyed by the server's id.
                        if (local) store.delete(local.id);
                        continue;
                    }
                    if (!local) {
                        // Brand-new row from another device. Do NOT trust the
                        // server's id as our local key (ids collide across
                        // devices) — let IndexedDB assign a fresh local id.
                        delete serverRow.id;
                        serverRow.lastSyncedUpdatedAt = (typeof serverRow.updatedAt === 'number' && isFinite(serverRow.updatedAt))
                            ? serverRow.updatedAt : Date.now();
                        serverRow.wasSynced = true;
                        serverRow.isRemote = isRemoteLog(serverRow);
                        store.add(serverRow);
                        continue;
                    }
                    // Local copy exists — apply the conflict-resolution rules.
                    if (local.lastSyncedUpdatedAt === null || local.lastSyncedUpdatedAt === undefined) {
                        // Local row has unsynced edits (marked dirty by
                        // markLogDirty). The server copy for this row is stale,
                        // so never clobber the local edit with it — regardless of
                        // the server's timestamp (which may be shifted ahead of
                        // the local clock). The next syncToCloud push will upload
                        // the local version and restore lastSyncedUpdatedAt.
                        continue;
                    }
                    if (typeof local.updatedAt === 'number' &&
                        local.updatedAt > serverRow.updatedAt) {
                        // Local row is newer than the server's copy — there is a
                        // pending local edit that has not yet been confirmed by the
                        // server (either still in the debounce window or the push
                        // ack hasn't landed). Do NOT overwrite local content with
                        // the stale server data. We keep the local row entirely
                        // intact so the next syncToCloud push can upload it.
                        //
                        // If lastSyncedUpdatedAt was set by a previous push that
                        // the server already confirmed (for an older version), keep
                        // it as-is — the next push will be triggered because
                        // local.updatedAt > local.lastSyncedUpdatedAt.
                        continue;
                    }
                    if (typeof local.lastSyncedUpdatedAt === 'number' &&
                        local.lastSyncedUpdatedAt > serverRow.updatedAt) {
                        // Local has already pushed a newer value to the server
                        // (or has a pending in-flight push). Keep the local
                        // updatedAt and lastSyncedUpdatedAt; the next push will
                        // upload the local change.
                        serverRow.updatedAt = local.updatedAt;
                        serverRow.lastSyncedUpdatedAt = local.lastSyncedUpdatedAt;
                    } else {
                        // Record the server's confirmed updatedAt as lastSyncedUpdatedAt
                        // so the next syncToCloud treats this row as already in sync.
                        serverRow.lastSyncedUpdatedAt = serverRow.updatedAt;
                    }
                    // Keep the local key (id) so we never clobber a different row.
                    serverRow.id = local.id;
                    serverRow.wasSynced = true;
                    serverRow.isRemote = isRemoteLog(serverRow);
                    store.put(serverRow);
                }
            };

            await txDone;
        }

        // Seal the pull cursor past every row just received (the raw server
        // timestamps were captured above, before the processing loop deleted
        // them) plus the server clock. On a forced full pull, discard any prior
        // cursor — it may be a stale future value left by the old
        // client-`Date.now()` sealing, which would otherwise suppress rows the
        // server accepts until its clock catches up.
        const priorCursor = forceFullPull ? 0 : (getLastSyncTime() || 0);
        setLastSyncTime(Math.max(priorCursor, data.serverTime || 0, newestReceivedMs));
        return { success: true, count: serverLogs.length };
    } catch (error) {
        console.error('syncFromCloud error:', error);
        return { success: false, error: error.message };
    }
}

let syncInFlight = null;

async function performSync() {
    if (!isAuthenticated()) return;
    if (syncInFlight) return syncInFlight;
    syncInFlight = (async () => {
        syncStatusEl.classList.remove('hidden');
        updateSyncStatus('syncing');
        // Push FIRST, then pull. Doing the pull first would race with a pending
        // syncAfterWrite from a recent local edit — the pull would bring back the
        // un-edited server row and overwrite the local edit before the push got a
        // chance to upload it. Pushing first guarantees any pending local changes
        // are on the server before we ingest anything.
        const upResult = await syncToCloud();
        // Cursor protocol v2 partitions the pull on server_updated_at. Force one
        // full pull so rows skipped by the old client-timestamp cursor are
        // recovered, then remember the upgrade is done.
        const needsFullPull = parseInt(localStorage.getItem('syncProtocolVersion') || '0', 10) < 2;
        const downResult = await syncFromCloud(needsFullPull);
        if (needsFullPull && downResult.success) {
            localStorage.setItem('syncProtocolVersion', '2');
        }
        if (!upResult.success || !downResult.success) {
            const upErr = upResult.success ? '' : (upResult.error || 'upload failed');
            const downErr = downResult.success ? '' : (downResult.error || 'fetch failed');
            syncStatusEl.title = [upErr, downErr].filter(Boolean).join('; ');
            updateSyncStatus('error');
        } else {
            syncStatusEl.title = '';
            checkConnectivity();
        }
        renderLogs();
    })();
    try {
        await syncInFlight;
    } finally {
        syncInFlight = null;
    }
}

let syncDebounceTimer = null;

function syncAfterWrite() {
    if (isAuthenticated()) {
        syncStatusEl.classList.remove('hidden');
        updateSyncStatus('syncing');
        // Collapse bursts of writes (e.g. rapid invoicing edits) into a single
        // push. Without clearing the previous timer each write stacked another
        // concurrent POST on top of the last.
        if (syncDebounceTimer !== null) {
            clearTimeout(syncDebounceTimer);
        }
        syncDebounceTimer = setTimeout(() => {
            syncDebounceTimer = null;
            syncToCloud().then(result => {
                if (!result.success) {
                    syncStatusEl.title = result.error || 'Background sync failed';
                    updateSyncStatus('error');
                } else {
                    syncStatusEl.title = '';
                    checkConnectivity();
                }
            });
        }, 1000);
    }
}

const syncStatusEl = document.getElementById('syncStatus');

syncStatusEl.addEventListener('click', () => {
    if (isAuthenticated()) {
        performSync();
    }
});

function updateSyncStatus(status) {
    const colors = { online: '#10b981', syncing: '#f59e0b', offline: '#ef4444', idle: '#6b7280', error: '#ef4444' };
    syncStatusEl.textContent = status === 'error' ? 'sync failed' : status;
    syncStatusEl.style.background = colors[status] + '20';
    syncStatusEl.style.color = colors[status];
}

function checkConnectivity() {
    if (!isAuthenticated()) {
        updateSyncStatus('idle');
        syncStatusEl.classList.add('hidden');
        return;
    }
    syncStatusEl.classList.remove('hidden');
    if (navigator.onLine) {
        updateSyncStatus('online');
    } else {
        updateSyncStatus('offline');
    }
}

window.addEventListener('online', checkConnectivity);
window.addEventListener('offline', checkConnectivity);

// --- Auth Modal ---

function showAuthModal() {
    if (isAuthenticated()) return;
    authModal.classList.remove('hidden');
    authError.style.display = 'none';
    authError.textContent = '';
    isLoginMode = true;
    tabLoginAuth.classList.add('active');
    tabRegisterAuth.classList.remove('active');
    tabChangePasswordAuth.classList.remove('active');
    tabChangePasswordAuth.style.display = 'none';
    changePasswordSection.style.display = 'none';
    authBtn.textContent = 'Login';
}

function hideAuthModal() {
    authModal.classList.add('hidden');
}

tabLoginAuth.addEventListener('click', () => {
    isLoginMode = true;
    tabLoginAuth.classList.add('active');
    tabRegisterAuth.classList.remove('active');
    tabChangePasswordAuth.classList.remove('active');
    tabChangePasswordAuth.style.display = 'inline-flex';
    authBtn.textContent = 'Login';
    changePasswordSection.style.display = 'none';
    authError.style.display = 'none';
});

tabRegisterAuth.addEventListener('click', () => {
    isLoginMode = false;
    tabRegisterAuth.classList.add('active');
    tabLoginAuth.classList.remove('active');
    tabChangePasswordAuth.classList.remove('active');
    tabChangePasswordAuth.style.display = 'inline-flex';
    authBtn.textContent = 'Register';
    changePasswordSection.style.display = 'none';
    authError.style.display = 'none';
});

tabChangePasswordAuth.addEventListener('click', () => {
    tabChangePasswordAuth.classList.add('active');
    tabLoginAuth.classList.remove('active');
    tabRegisterAuth.classList.remove('active');
    changePasswordSection.style.display = 'block';
    authError.style.display = 'none';
    changePasswordError.style.display = 'none';
    changePasswordSuccess.style.display = 'none';
});

btnCloseAuth.addEventListener('click', hideAuthModal);

authBtn.addEventListener('click', async () => {
    const email = authEmail.value;
    const password = authPassword.value;

    if (!email || !password) {
        authError.textContent = 'Please enter both email and password';
        authError.style.display = 'block';
        return;
    }

    if (!isLoginMode && password.length < 8) {
        authError.textContent = 'Password must be at least 8 characters';
        authError.style.display = 'block';
        return;
    }

    try {
        const endpoint = isLoginMode ? '/api/auth/login' : '/api/auth/register';
        const response = await fetch(`${API_BASE}${endpoint}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password })
        });

        const data = await response.json();

        if (response.ok && data.token) {
            const newUserId = String(data.userId);
            const previousUserId = localStorage.getItem('activeUserId');
            // If a different account signs in on this device, purge the local
            // rows before syncing. Otherwise the previous account's logs would
            // be pushed under this account's token and merged into its data.
            if (previousUserId && previousUserId !== newUserId) {
                const confirmed = confirm('A different account is signing in on this device. Local entries from the previous account will be removed to prevent them being uploaded to this account. Continue?');
                if (!confirmed) {
                    authError.textContent = 'Sign-in cancelled to protect local data.';
                    authError.style.display = 'block';
                    return;
                }
                try {
                    await clearLocalLogs();
                    localStorage.removeItem('lastSyncTime');
                    localStorage.removeItem('syncProtocolVersion');
                } catch (e) {
                    console.log('Failed to clear local logs on account switch:', e);
                }
            }
            localStorage.setItem('activeUserId', newUserId);
            localStorage.setItem('authToken', data.token);
            localStorage.setItem('userId', data.userId);
            localStorage.setItem('userEmail', data.email);
            hideAuthModal();
            checkConnectivity();
            performSync();
        } else {
            authError.textContent = data.error || 'Authentication failed';
            authError.style.display = 'block';
        }
    } catch (e) {
        authError.textContent = 'Network error';
        authError.style.display = 'block';
    }
});

authPassword.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') authBtn.click();
});

changePasswordBtn.addEventListener('click', async () => {
    const currentPassword = changeCurrentPassword.value;
    const newPassword = changeNewPassword.value;
    const confirmPassword = changeConfirmPassword.value;

    if (!currentPassword || !newPassword || !confirmPassword) {
        changePasswordError.textContent = 'Please fill in all fields';
        changePasswordError.style.display = 'block';
        changePasswordSuccess.style.display = 'none';
        return;
    }

    if (newPassword !== confirmPassword) {
        changePasswordError.textContent = 'New passwords do not match';
        changePasswordError.style.display = 'block';
        changePasswordSuccess.style.display = 'none';
        return;
    }

    if (newPassword.length < 8) {
        changePasswordError.textContent = 'New password must be at least 8 characters';
        changePasswordError.style.display = 'block';
        changePasswordSuccess.style.display = 'none';
        return;
    }

    try {
        const response = await fetch(`${API_BASE}/api/auth/password`, {
            method: 'PUT',
            headers: getAuthHeaders(),
            body: JSON.stringify({ currentPassword, newPassword })
        });

        const data = await response.json();

        if (response.ok && data.success) {
            if (data.token) {
                localStorage.setItem('authToken', data.token);
            }
            changePasswordSuccess.textContent = 'Password updated! Other devices have been signed out.';
            changePasswordSuccess.style.display = 'block';
            changePasswordError.style.display = 'none';
            changeCurrentPassword.value = '';
            changeNewPassword.value = '';
            changeConfirmPassword.value = '';
        } else {
            changePasswordError.textContent = data.error || 'Failed to update password';
            changePasswordError.style.display = 'block';
            changePasswordSuccess.style.display = 'none';
        }
    } catch (e) {
        changePasswordError.textContent = 'Network error';
        changePasswordError.style.display = 'block';
        changePasswordSuccess.style.display = 'none';
    }
});

// Show auth modal on page load if not authenticated
if (!isAuthenticated()) {
    showAuthModal();
}

// User menu dropdown toggle
btnUserMenu.addEventListener('click', () => {
    userDropdown.classList.toggle('hidden');
});

// Hide dropdown when clicking outside
document.addEventListener('click', (e) => {
    if (!userMenuWrapper.contains(e.target)) {
        userDropdown.classList.add('hidden');
    }
});

// Change Password handler
btnChangePasswordDropdown.addEventListener('click', () => {
    if (!isAuthenticated()) return;
    userDropdown.classList.add('hidden');
    authModal.classList.remove('hidden');
    authError.style.display = 'none';
    authError.textContent = '';
    // Switch to the change password tab
    tabLoginAuth.classList.remove('active');
    tabRegisterAuth.classList.remove('active');
    tabChangePasswordAuth.classList.add('active');
    tabChangePasswordAuth.style.display = 'inline-flex';
    changePasswordSection.style.display = 'block';
    changePasswordError.style.display = 'none';
    changePasswordError.textContent = '';
    changePasswordSuccess.style.display = 'none';
    changePasswordSuccess.textContent = '';
    changeCurrentPassword.value = '';
    changeNewPassword.value = '';
    changeConfirmPassword.value = '';
});

// Logout handler
btnLogoutDropdown.addEventListener('click', async () => {
    if (!isAuthenticated()) return;
    userDropdown.classList.add('hidden');
    try {
        await fetch(`${API_BASE}/api/auth/logout`, {
            method: 'POST',
            headers: getAuthHeaders()
        });
    } catch (e) {
        console.log('Logout request failed:', e);
    }
    localStorage.removeItem('authToken');
    localStorage.removeItem('userId');
    localStorage.removeItem('userEmail');
    localStorage.removeItem('lastSyncTime');
    syncStatusEl.classList.add('hidden');
    showAuthModal();
});

/* ==================== Invoicing Mode ==================== */

function getBillableDisplay(log) {
    if (log.billableTime && log.billableTime !== '1') {
        return log.billableTime;
    }
    const isRemote = isRemoteLog(log);
    return formatBillableTime(
        isRemote ? null : log.travelDurationMs,
        isRemote ? null : log.onSiteDurationMs,
        logDurationMs(log)
    );
}

function enterInvoicingMode() {
    isInvoicingMode = true;
    localStorage.setItem('invoicingMode', 'true');
    document.body.classList.add('invoicing-active');
    recentLogsSection.classList.add('hidden');
    invoicingContainer.classList.remove('hidden');
    btnInvoicingMode.textContent = 'Exit Invoice Mode';
    renderInvoicingMode();
}

function exitInvoicingMode() {
    isInvoicingMode = false;
    localStorage.removeItem('invoicingMode');
    document.body.classList.remove('invoicing-active');
    invoicingContainer.classList.add('hidden');
    recentLogsSection.classList.remove('hidden');
    btnInvoicingMode.textContent = 'Invoice Mode';
    renderLogs();
}

if (btnInvoicingMode) {
    btnInvoicingMode.addEventListener('click', () => {
        if (isInvoicingMode) {
            exitInvoicingMode();
        } else {
            enterInvoicingMode();
        }
    });
}

if (btnExitInvoicing) {
    btnExitInvoicing.addEventListener('click', () => {
        exitInvoicingMode();
    });
}

let invoSortCol = null;
let invoSortDir = 'asc';

function renderInvoicingMode() {
    if (!db || !isInvoicingMode) return;
    const store = db.transaction(["logs"], "readonly").objectStore("logs");
    const request = store.getAll();

    request.onsuccess = () => {
        let logs = request.result.filter(log => !log._deleted);

        if (invoSortCol) {
            logs.sort((a, b) => {
                const aVal = getInvoSortVal(a, invoSortCol);
                const bVal = getInvoSortVal(b, invoSortCol);
                if (aVal < bVal) return invoSortDir === 'asc' ? -1 : 1;
                if (aVal > bVal) return invoSortDir === 'asc' ? 1 : -1;
                return 0;
            });
        } else {
            logs.sort((a, b) => {
                return (logStartMs(b) || 0) - (logStartMs(a) || 0);
            });
        }

        if (logs.length === 0) {
            invoicingGridBody.innerHTML = '<tr><td colspan="8" class="empty-state">No logged hours found.</td></tr>';
            return;
        }

        let html = '';
        logs.forEach(log => {
            const billableDisplay = getBillableDisplay(log);
            const invoiceVal = log.invoiceNumber || '';
            const dateStr = formatLogDate(logStartMs(log), log.startOffset, { month: 'short', day: 'numeric', year: 'numeric' });
            html += '<tr class="invoicing-row" data-log-id="' + log.id + '">';
            html += '<td class="inv-cell-remote">' + (log.isRemote ? '<span class="remote-badge">Yes</span>' : '<span class="remote-badge" style="background-color:var(--bg-secondary, #f3f4f6); color:var(--text-muted, #6b7280);">No</span>') + '</td>';
            html += '<td class="inv-cell-date">' + dateStr + '</td>';
            html += '<td class="inv-cell-client">' + escapeHtml(log.client) + '</td>';
            html += '<td class="inv-cell-billable" contenteditable="true" data-field="billableTime" data-id="' + log.id + '" data-original="' + escapeHtml(billableDisplay) + '" title="Click to edit billable hours">' + escapeHtml(billableDisplay) + '</td>';
            html += '<td class="inv-cell-notes" contenteditable="true" data-field="notes" data-id="' + log.id + '" data-original="' + escapeHtml(log.notes || '') + '" title="Click to edit notes">' + (log.notes && log.notes.trim() ? formatNotesDisplay(log.notes) : '<em style="color:var(--text-muted, #9ca3af);">No notes</em>') + '</td>';
            html += '<td class="inv-cell-parts">' + (log.parts ? escapeHtml(log.parts) : '') + '</td>';
            html += '<td class="inv-cell-invoice" contenteditable="true" data-field="invoiceNumber" data-id="' + log.id + '" data-original="' + escapeHtml(invoiceVal) + '" title="Click to add invoice number">' + (invoiceVal ? escapeHtml(invoiceVal) : '') + '</td>';
            html += '<td class="inv-cell-actions"><button class="btn-inv-edit" onclick="editLog(' + log.id + ')">Edit</button> <button class="btn-inv-delete" onclick="deleteLog(' + log.id + ')">Delete</button></td>';
            html += '</tr>';
        });

        invoicingGridBody.innerHTML = html;
        updateInvoSortIndicators();
    };

    request.onerror = () => {
        invoicingGridBody.innerHTML = '<tr><td colspan="8" class="empty-state">Failed to load logs.</td></tr>';
    };
}

function getInvoSortVal(log, col) {
    switch (col) {
        case 'client': return log.client.toLowerCase();
        case 'billableTime': return parseFloat(getBillableDisplay(log)) || 0;
        case 'notes': return (log.notes || '').toLowerCase();
        case 'parts': return (log.parts || '').toLowerCase();
        case 'invoiceNumber': return (log.invoiceNumber || '').toLowerCase();
        case 'isRemote': return log.isRemote ? '1' : '0';
        case 'date': return logStartMs(log) || 0;
        default: return '';
    }
}

function updateInvoSortIndicators() {
    invoicingGrid.querySelectorAll('th[data-col]').forEach(th => {
        th.classList.remove('sort-asc', 'sort-desc');
        if (th.getAttribute('data-col') === invoSortCol) {
            th.classList.add(invoSortDir === 'asc' ? 'sort-asc' : 'sort-desc');
        }
    });
}

invoicingGrid.querySelectorAll('th[data-col]').forEach(th => {
    th.addEventListener('click', () => {
        const col = th.getAttribute('data-col');
        if (invoSortCol === col) {
            invoSortDir = invoSortDir === 'asc' ? 'desc' : 'asc';
        } else {
            invoSortCol = col;
            invoSortDir = 'asc';
        }
        renderInvoicingMode();
    });
});

function notesCellHtml(raw) {
    if (!raw || raw.trim() === '') return '';
    return formatNotesDisplay(raw);
}

function readNotesCell(cell) {
    const clone = cell.cloneNode(true);
    clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    return clone.textContent.trim();
}

// Keep the formatted notes display while editing so the visible line breaks
// survive copy/paste; only rewrite the stored notes when the text changed.
invoicingGridBody.addEventListener('focusin', (e) => {
    const cell = e.target;
    if (!cell.hasAttribute('contenteditable')) return;
    if (cell.getAttribute('data-field') !== 'notes') return;
    const raw = cell.getAttribute('data-original') || '';
    const html = notesCellHtml(raw);
    if (cell.innerHTML !== html) {
        cell.innerHTML = html;
    }
    cell.setAttribute('data-edit-baseline', readNotesCell(cell));
});

invoicingGridBody.addEventListener('keydown', (e) => {
    const cell = e.target;
    if (!cell.hasAttribute('contenteditable')) return;

    if (e.key === 'Enter') {
        e.preventDefault();
        cell.blur();
    }

    if (e.key === 'Escape') {
        e.preventDefault();
        const original = cell.getAttribute('data-original') || '';
        if (cell.getAttribute('data-field') === 'notes') {
            cell.innerHTML = notesCellHtml(original);
            cell.setAttribute('data-edit-baseline', readNotesCell(cell));
        } else {
            cell.textContent = original;
        }
        cell.blur();
    }
});

invoicingGridBody.addEventListener('paste', (e) => {
    const cell = e.target;
    if (!cell.hasAttribute('contenteditable')) return;
    if (cell.getAttribute('data-field') !== 'notes') return;
    const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
    e.preventDefault();
    if (!text) return;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const fragment = document.createDocumentFragment();
    lines.forEach((line, index) => {
        if (index > 0) fragment.appendChild(document.createElement('br'));
        if (line) fragment.appendChild(document.createTextNode(line));
    });
    const lastNode = fragment.lastChild;
    range.deleteContents();
    range.insertNode(fragment);
    if (lastNode) {
        range.setStartAfter(lastNode);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
    }
});

invoicingGridBody.addEventListener('blur', function(e) {
    const cell = e.target;
    if (!cell.hasAttribute('contenteditable')) return;
    saveInvoicingCell(cell);
}, true);

async function saveInvoicingCell(cell) {
    const field = cell.getAttribute('data-field');
    const id = parseInt(cell.getAttribute('data-id'));
    if (!field || isNaN(id)) return;

    let value;
    if (field === 'notes') {
        value = readNotesCell(cell);
        const baseline = cell.getAttribute('data-edit-baseline');
        cell.removeAttribute('data-edit-baseline');
        if (baseline !== null && value === baseline) return;
    } else {
        value = cell.textContent.trim();
    }

    cell.setAttribute('data-original', value);
    cell.classList.add('inv-row-saving');

    try {
        const tx = db.transaction(['logs'], 'readwrite');
        const store = tx.objectStore('logs');
        const log = await new Promise((resolve, reject) => {
            const getReq = store.get(id);
            getReq.onsuccess = () => resolve(getReq.result);
            getReq.onerror = () => reject(getReq.error);
        });

        if (!log) {
            cell.classList.remove('inv-row-saving');
            alert('Log entry not found.');
            return;
        }

        if (field === 'invoiceNumber') {
            log.invoiceNumber = value;
        } else if (field === 'billableTime') {
            log.billableTime = (value === 'sales call' || isNaN(parseFloat(value)) || parseFloat(value) <= 0) ? '1' : value;
        } else if (field === 'notes') {
            log.notes = value;
        }

        markLogDirty(log);

        await new Promise((resolve, reject) => {
            const putReq = store.put(log);
            putReq.onsuccess = () => resolve();
            putReq.onerror = () => reject(putReq.error);
        });

        cell.classList.remove('inv-row-saving');
        syncAfterWrite();
    } catch (err) {
        cell.classList.remove('inv-row-saving');
        alert('Failed to save: ' + err.message);
    }
}

/* ==================== End Invoicing Mode ==================== */

// --- Dark mode toggle ---

const btnDarkMode = document.getElementById('btnDarkMode');

const isDarkMode = document.documentElement.classList.contains('dark');
btnDarkMode.textContent = isDarkMode ? 'Light' : 'Dark';

btnDarkMode.addEventListener('click', () => {
    document.documentElement.classList.toggle('dark');
    const isDark = document.documentElement.classList.contains('dark');
    localStorage.setItem('theme', isDark ? 'dark' : 'light');
    btnDarkMode.textContent = isDark ? 'Light' : 'Dark';
});

// Service Worker registration
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('sw.js')
            .then(registration => {
                console.log('SW registered: ', registration);
                if (registration.waiting) {
                    showUpdateAvailablePrompt();
                }
                registration.addEventListener('updatefound', () => {
                    const installingWorker = registration.installing;
                    if (installingWorker) {
                        installingWorker.addEventListener('statechange', () => {
                            if (installingWorker.state === 'installed' && navigator.serviceWorker.controller) {
                                showUpdateAvailablePrompt();
                            }
                        });
                    }
                });
            })
            .catch(registrationError => {
                console.log('SW registration failed: ', registrationError);
            });
    });
}

function showUpdateAvailablePrompt() {
    const reloadBtn = document.createElement('button');
    reloadBtn.textContent = 'Reload';
    reloadBtn.style.cssText = 'margin-left: 0.5rem; padding: 0.25rem 0.5rem; border: none; border-radius: 0.25rem; background: var(--primary); color: white; cursor: pointer; font-size: 0.75rem;';
    reloadBtn.onclick = () => location.reload();

    const banner = document.createElement('div');
    banner.id = 'updateBanner';
    banner.style.cssText = 'position: fixed; bottom: 1rem; left: 50%; transform: translateX(-50%); background: var(--bg-card); border: 1px solid var(--border-color); border-radius: 0.5rem; padding: 0.5rem 1rem; box-shadow: var(--shadow-lg); font-size: 0.875rem; color: var(--text-main); z-index: 1000; display: flex; align-items: center; gap: 0.5rem;';
    banner.innerHTML = '<span>New version available!</span>';
    banner.appendChild(reloadBtn);
    document.body.appendChild(banner);

    setTimeout(() => {
        if (banner.parentNode) banner.parentNode.removeChild(banner);
    }, 10000);
}
