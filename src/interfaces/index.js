/**
 * Entry points Apps Script calls: the bound macro (`updateExchangeRates`),
 * the custom menu (`onOpen`) and the permission helper (`authorizeScopes`). Kept thin — orchestration only,
 * delegating computation to `domain/` and I/O to `infrastructure/`.
 *
 * This and `interfaces/webapp.js` are the only files allowed to reference
 * the bare Apps Script globals (SpreadsheetApp, DriveApp, UrlFetchApp,
 * PropertiesService, Utilities, ContentService) directly — every other
 * layer receives them as explicit parameters. Not unit-tested here
 * (exercising it would mean faking all five globals at once, for very
 * little signal); validated instead by running the pushed macro for
 * real, end-to-end, against the live Sheet. `domain/` and
 * `infrastructure/` carry the real test coverage.
 *
 * Calls domain/infrastructure functions by bare name (no `require`) —
 * this works because Apps Script concatenates every file in the project
 * into one flat global scope at runtime. See AGENTS.md for why this is
 * safe and what it does NOT let us do (unit-test this file in isolation).
 */

var VALUES_SHEET_NAME = "VALUES";

/**
 * Creates the "Rate Values" custom menu when the spreadsheet opens.
 */
function onOpen() {
  SpreadsheetApp.getUi().createMenu("Rate Values").addItem("Update", "updateExchangeRates").addToUi();
}

/**
 * Asks Apps Script for every permission the macro needs, so the consent
 * screen can be accepted once from the editor (pick `authorizeScopes` in the
 * function list and press Run). Run it after any deploy that changes the
 * manifest scopes, and whenever the macro fails with "You do not have
 * permission to call ...".
 *
 * It lives in the repository on purpose: the macro reaches `UrlFetchApp` and
 * `DriveApp` through injected parameters, which scope inference can miss, and a
 * deploy (`clasp push`) makes the project match `src/`, so a helper that exists
 * only in the editor does not survive it.
 * Each service is touched directly here, and nothing is sent or read:
 * `getRequest` builds a request without issuing it, and only the name of the
 * spreadsheet and of the Drive root folder is requested (never logged).
 */
function authorizeScopes() {
  SpreadsheetApp.getActiveSpreadsheet().getName();
  UrlFetchApp.getRequest("https://www.googleapis.com/");
  DriveApp.getRootFolder().getName();
  console.log("authorizeScopes: spreadsheet, external request and Drive access are authorized.");
}

/**
 * Syncs one sheet tab against its already-converted, legacy-shaped CSV
 * rows (currency_code,rate_date,value_clp -- see buildValuesCsvRows).
 * Currently only called for the VALUES tab, but kept generic (sheet
 * name + rows as parameters) instead of hardcoding VALUES inside it,
 * so a second tab could reuse the same load/compute/write sequence again
 * without duplicating it.
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} spreadsheet
 * @param {string} sheetName
 * @param {Array<Array<*>>} legacyCsvRows
 * @returns {{updatedCount: number, insertedCount: number, untouchedCount: number}|null} null if the tab doesn't exist (alert already shown)
 */
function syncSheetTab(spreadsheet, sheetName, legacyCsvRows) {
  var sheet = spreadsheet.getSheetByName(sheetName);
  if (!sheet) {
    var notFoundMessage = 'Sheet tab "' + sheetName + '" was not found in this spreadsheet.';
    showSyncFailure(spreadsheet, notFoundMessage);
    return null;
  }

  var columnResolution = resolveCsvColumns(legacyCsvRows[0]);
  var existingRows = readExistingRows(sheet);
  console.log('Loaded ' + existingRows.length + ' existing row(s) from "' + sheetName + '".');

  var plan = computeUpsertPlan({
    existingRows: existingRows,
    csvRows: legacyCsvRows,
    columns: columnResolution.columns,
    timeZone: spreadsheet.getSpreadsheetTimeZone(),
    executionTimestamp: new Date(),
  });

  if (plan.skippedRowNumbers.length > 0) {
    console.warn(
      '"' + sheetName + '": skipped ' + plan.skippedRowNumbers.length + ' invalid row(s) at line(s): ' + plan.skippedRowNumbers.join(", ")
    );
  }

  if (plan.updatedCount > 0 || plan.insertedCount > 0) {
    writeRows(sheet, plan.rows);
    console.log('"' + sheetName + '" grid updated: ' + plan.rows.length + ' total row(s) written.');
  } else {
    console.log('"' + sheetName + '": no updates or inserts needed - sheet write skipped.');
  }

  return { updatedCount: plan.updatedCount, insertedCount: plan.insertedCount, untouchedCount: plan.untouchedCount };
}

/**
 * Synchronizes financial data: triggers the pf-svc-reference combined export,
 * reads the resulting CSV from Drive regardless of that call's outcome,
 * converts every row of it (every code pf-svc-reference exports, regardless of
 * its own EXCHANGE_RATE/ECONOMIC_INDEX classification -- see
 * buildValuesCsvRows), and performs an incremental upsert into the
 * VALUES sheet tab. See docs/api.md for the full behavior contract.
 * Kept as `updateExchangeRates` (not renamed) so any existing
 * menu/trigger binding to this exact function name keeps working, even
 * though it now syncs the VALUES tab rather than exchange rates
 * directly.
 */
function updateExchangeRates() {
  var config = getConfig(PropertiesService);

  console.log(
    'Starting financial data synchronization. Sheets="' +
      VALUES_SHEET_NAME +
      '" DriveFileId="' +
      config.driveFileId +
      '"'
  );

  // Step 1: trigger the pf-svc-reference combined export -- best-effort. Step 3
  // reads whatever CSV Drive currently has regardless of this call's outcome.
  var apiStatusSummary = "";
  try {
    var startTime = new Date().getTime();
    var exportResult = triggerFinancialDataExport(UrlFetchApp, config, {
      lookback_days: 90,
      forward_days: 30,
    });
    var elapsedMs = new Date().getTime() - startTime;

    if (exportResult.statusCode >= 200 && exportResult.statusCode < 300) {
      apiStatusSummary = "API: OK (" + exportResult.statusCode + ")";
      console.log("Export API responded in " + elapsedMs + " ms with status " + exportResult.statusCode);
    } else {
      apiStatusSummary = "API: Failed (" + exportResult.statusCode + ")";
      console.warn("Export API returned a non-2xx status (" + exportResult.statusCode + "): " + exportResult.body);
    }
  } catch (error) {
    apiStatusSummary = "API: Connection Error";
    console.error("Exception while triggering the export: " + error);
  }

  // Step 2: read + parse the combined CSV from Drive.
  var spreadsheet = getActiveSpreadsheet(SpreadsheetApp);
  var rawCsvRows;
  try {
    rawCsvRows = fetchCsvRows(DriveApp, Utilities, config.driveFileId);
    console.log("CSV parsed: " + rawCsvRows.length + " line(s) including header.");
  } catch (err) {
    var fileErrorMessage = "Failed to access or parse CSV from Drive: " + err.message;
    console.error(fileErrorMessage);
    showSyncFailure(spreadsheet, fileErrorMessage);
    return;
  }

  if (!rawCsvRows || rawCsvRows.length <= 1) {
    var emptyMessage = "The CSV file does not contain any data rows.";
    console.warn(emptyMessage);
    showSyncFailure(spreadsheet, emptyMessage);
    return;
  }

  // Step 3: convert every row of the combined CSV into the sheet's
  // legacy row shape (pure -- see src/domain/). No series_type filtering
  // happens here -- see buildValuesCsvRows for why.
  var extraction = buildValuesCsvRows(rawCsvRows);
  console.log("Detected headers: [" + extraction.normalizedHeader.join(", ") + "]");
  if (!extraction.isComplete) {
    var missingColumnsMessage =
      "CSV is missing one or more required columns ('series_type', 'code', 'period_date', 'value').";
    console.error(missingColumnsMessage);
    showSyncFailure(spreadsheet, missingColumnsMessage);
    return;
  }
  if (extraction.skippedRowNumbers.length > 0) {
    console.warn(
      "Skipped " +
        extraction.skippedRowNumbers.length +
        " malformed row(s) (too few columns) at line(s): " +
        extraction.skippedRowNumbers.join(", ")
    );
  }

  // Step 4: locate the VALUES sheet tab and upsert it (pure planning
  // logic shared via syncSheetTab -- see above).
  var valuesSummary = syncSheetTab(spreadsheet, VALUES_SHEET_NAME, extraction.valuesCsvRows);
  if (!valuesSummary) {
    return;
  }

  // Step 5: summarize the sync result in one toast.
  var summaryMessage =
    "[" +
    apiStatusSummary +
    "] " +
    VALUES_SHEET_NAME +
    " -> Updated: " +
    valuesSummary.updatedCount +
    " | New: " +
    valuesSummary.insertedCount +
    " | Untouched: " +
    valuesSummary.untouchedCount;
  console.log(summaryMessage);
  spreadsheet.toast(summaryMessage, "Synchronization Complete", 7);
}

if (typeof module !== "undefined") {
  module.exports = { onOpen: onOpen, updateExchangeRates: updateExchangeRates, authorizeScopes: authorizeScopes };
}
