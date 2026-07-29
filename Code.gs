/**
 * ============================================================
 *  МЕРЧЕНДАЙЗИНГ — BACKEND НА GOOGLE APPS SCRIPT
 * ============================================================
 * Разверните как Web App:
 *   Deploy -> New deployment -> Type: Web app
 *   Execute as: Me
 *   Who has access: Anyone (URL остаётся секретным + защищён API_KEY)
 *
 * Перед деплоем обязательно задайте Script Properties (File -> Project properties
 * -> Script properties):
 *   API_KEY          — любая длинная случайная строка, та же должна быть в
 *                       lib/config/app_config.dart (apiKey)
 *   DRIVE_FOLDER_ID   — ID папки Google Drive для хранения фото
 *                       (создайте папку, возьмите ID из её URL)
 *
 * Структура листов таблицы — см. SHEETS_SETUP.md в этой же папке.
 * ============================================================
 */

const SESSION_TTL_HOURS = 12;

function doPost(e) {
  try {
    const requestData = JSON.parse(e.postData.contents);

    if (!validateApiKey_(requestData)) {
      return jsonOut_({ status: 'error', message: 'Invalid API key' });
    }

    const action = requestData.action;
    switch (action) {
      case 'login':
        return handleLogin_(requestData);
      case 'getBusinesses':
        return handleGetBusinesses_(requestData);
      case 'getTasks':
        return handleGetTasks_(requestData);
      case 'submitCheckIn':
        return handleSubmitCheckIn_(requestData);
      case 'submitCheckOut':
        return handleSubmitCheckOut_(requestData);
      case 'submitReport':
        return handleSubmitReport_(requestData);
      case 'submitChecklist':
        return handleSubmitChecklist_(requestData);
      case 'uploadPhoto':
        return handleUploadPhoto_(requestData);
      case 'getAdminStatus':
        return handleGetAdminStatus_(requestData);
      default:
        return jsonOut_({ status: 'error', message: 'Invalid action' });
    }
  } catch (err) {
    return jsonOut_({ status: 'error', message: err.toString() });
  }
}

// ---------------------------------------------------------------
// AUTH
// ---------------------------------------------------------------

function validateApiKey_(data) {
  const expected = PropertiesService.getScriptProperties().getProperty('API_KEY');
  return expected && data.apiKey === expected;
}

function handleLogin_(data) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const users = sheetToObjects_(ss.getSheetByName('Users'));
  const user = users.find(u => String(u.PIN) === String(data.pin));

  if (!user) {
    return jsonOut_({ status: 'error', message: 'Неверный PIN-код' });
  }

  const token = Utilities.getUuid();
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_HOURS * 60 * 60 * 1000);

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    let sessions = ss.getSheetByName('Sessions');
    if (!sessions) {
      sessions = ss.insertSheet('Sessions');
      sessions.appendRow(['Token', 'User_ID', 'Created_At', 'Expires_At']);
    }
    sessions.appendRow([token, user.User_ID, now.toISOString(), expires.toISOString()]);
  } finally {
    lock.releaseLock();
  }

  return jsonOut_({
    status: 'success',
    token: token,
    userId: user.User_ID,
    name: user.Name,
    role: user.Role,
  });
}

/** Возвращает {userId, role} или null, если токен неверный/просрочен */
function checkSession_(token) {
  if (!token) return null;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sessions = ss.getSheetByName('Sessions');
  if (!sessions) return null;
  const rows = sheetToObjects_(sessions);
  const session = rows.find(r => r.Token === token);
  if (!session) return null;
  if (new Date(session.Expires_At) < new Date()) return null;

  const users = sheetToObjects_(ss.getSheetByName('Users'));
  const user = users.find(u => u.User_ID === session.User_ID);
  if (!user) return null;
  return { userId: user.User_ID, role: user.Role, name: user.Name };
}

// ---------------------------------------------------------------
// BUSINESSES (мультибизнес: мерч, банкоматы, и т.д.)
// ---------------------------------------------------------------

function handleGetBusinesses_(data) {
  const session = checkSession_(data.token);
  if (!session) return jsonOut_({ status: 'error', message: 'Сессия истекла, войдите заново' });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName('Businesses');
  const rows = sheetToObjects_(sheet);

  const businesses = rows.map(b => {
    let schema = [];
    try {
      schema = b.Checklist_Schema_JSON ? JSON.parse(b.Checklist_Schema_JSON) : [];
    } catch (e) {
      schema = [];
    }
    return {
      businessId: b.Business_ID,
      name: b.Name,
      icon: b.Icon || '📋',
      color: b.Color || '#3F51B5',
      checklistSchema: schema,
    };
  });

  return jsonOut_({ status: 'success', businesses: businesses });
}

// ---------------------------------------------------------------
// TASKS / CATALOG
// ---------------------------------------------------------------

function handleGetTasks_(data) {
  const session = checkSession_(data.token);
  if (!session) return jsonOut_({ status: 'error', message: 'Сессия истекла, войдите заново' });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const tasks = sheetToObjects_(ss.getSheetByName('Tasks'));
  const stores = sheetToObjects_(ss.getSheetByName('Stores'));
  const products = sheetToObjects_(ss.getSheetByName('Products'));

  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  // Точки без Business_ID (старые строки, добавленные до мультибизнеса) считаем 'merch'
  const requestedBusinessId = data.businessId || 'merch';

  const myTasks = tasks
    .filter(t => t.User_ID === session.userId && formatDateCell_(t.Scheduled_Date) === today)
    .map(t => {
      const store = stores.find(s => s.Store_ID === t.Store_ID) || {};
      const storeBusinessId = store.Business_ID || 'merch';
      return { t, store, storeBusinessId };
    })
    .filter(x => x.storeBusinessId === requestedBusinessId)
    .map(x => ({
      taskId: x.t.Task_ID,
      storeId: x.t.Store_ID,
      storeName: x.store.Name || '',
      address: x.store.Address || '',
      lat: Number(x.store.Latitude) || 0,
      lng: Number(x.store.Longitude) || 0,
      allowedRadiusMeters: Number(x.store.Allowed_Radius_Meters) || 100,
      status: x.t.Status || 'Pending',
      scheduledDate: x.t.Scheduled_Date,
    }));

  const productList = products.map(p => ({
    productId: p.Product_ID,
    category: p.Category,
    skuName: p.SKU_Name,
    barcode: p.Barcode,
    price: Number(p.Price) || 0,
  }));

  return jsonOut_({ status: 'success', tasks: myTasks, products: productList });
}

// ---------------------------------------------------------------
// VISITS (CHECK-IN / CHECK-OUT)
// ---------------------------------------------------------------

function haversineMeters_(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function handleSubmitCheckIn_(data) {
  const session = checkSession_(data.token);
  if (!session) return jsonOut_({ status: 'error', message: 'Сессия истекла, войдите заново' });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const logSheet = ss.getSheetByName('Visits_Log');
    const logId = 'LOG_' + new Date().getTime();

    // Серверная перепроверка расстояния (защита от подделки данных на клиенте)
    const stores = sheetToObjects_(ss.getSheetByName('Stores'));
    const store = stores.find(s => s.Store_ID === data.storeId);
    let serverDistance = data.distanceError;
    if (store) {
      serverDistance = haversineMeters_(
        data.lat, data.lng, Number(store.Latitude), Number(store.Longitude)
      );
    }

    const status = data.isMockLocation ? 'Mock_Location_Flagged' : 'In_Progress';

    logSheet.appendRow([
      logId,
      session.userId,
      data.storeId,
      data.checkInTime,
      '',
      data.lat,
      data.lng,
      serverDistance,
      status,
    ]);

    // Обновляем статус задачи на "В работе"
    const taskSheet = ss.getSheetByName('Tasks');
    const taskValues = taskSheet.getDataRange().getValues();
    for (let i = 1; i < taskValues.length; i++) {
      if (taskValues[i][1] === session.userId && taskValues[i][2] === data.storeId) {
        taskSheet.getRange(i + 1, 4).setValue('In_Progress'); // колонка Status
        break;
      }
    }

    return jsonOut_({ status: 'success', logId: logId, distanceMeters: serverDistance });
  } finally {
    lock.releaseLock();
  }
}

function handleSubmitCheckOut_(data) {
  const session = checkSession_(data.token);
  if (!session) return jsonOut_({ status: 'error', message: 'Сессия истекла, войдите заново' });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const logSheet = ss.getSheetByName('Visits_Log');
    const values = logSheet.getDataRange().getValues();
    let found = false;
    for (let i = 1; i < values.length; i++) {
      if (values[i][0] === data.logId) {
        logSheet.getRange(i + 1, 5).setValue(data.checkOutTime); // CheckOut_Time
        logSheet.getRange(i + 1, 9).setValue('Completed'); // Status
        found = true;
        break;
      }
    }
    if (!found) return jsonOut_({ status: 'error', message: 'Визит не найден' });
    return jsonOut_({ status: 'success' });
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------
// REPORTS (SKU)
// ---------------------------------------------------------------

function handleSubmitReport_(data) {
  const session = checkSession_(data.token);
  if (!session) return jsonOut_({ status: 'error', message: 'Сессия истекла, войдите заново' });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = ss.getSheetByName('Report_Details');
    const rows = data.items.map(item => [
      'RPT_' + new Date().getTime() + '_' + Math.floor(Math.random() * 10000),
      data.logId,
      item.productId,
      item.isAvailable,
      item.stockQty,
      item.facingQty,
      item.actualPrice,
    ]);
    if (rows.length > 0) {
      sheet
        .getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length)
        .setValues(rows);
    }
    return jsonOut_({ status: 'success', count: rows.length });
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------
// CHECKLISTS (генерик-отчёт для не-мерч бизнесов, например банкоматы)
// ---------------------------------------------------------------

function handleSubmitChecklist_(data) {
  const session = checkSession_(data.token);
  if (!session) return jsonOut_({ status: 'error', message: 'Сессия истекла, войдите заново' });

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    let sheet = ss.getSheetByName('Checklist_Reports');
    if (!sheet) {
      sheet = ss.insertSheet('Checklist_Reports');
      sheet.appendRow(['Report_ID', 'Log_ID', 'Business_ID', 'Payload_JSON', 'Timestamp']);
    }
    const reportId = 'CHK_' + new Date().getTime();
    sheet.appendRow([
      reportId,
      data.logId,
      data.businessId || '',
      JSON.stringify(data.answers || {}),
      new Date().toISOString(),
    ]);
    return jsonOut_({ status: 'success', reportId: reportId });
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------
// PHOTOS
// ---------------------------------------------------------------

function handleUploadPhoto_(data) {
  const session = checkSession_(data.token);
  if (!session) return jsonOut_({ status: 'error', message: 'Сессия истекла, войдите заново' });

  const folderId = PropertiesService.getScriptProperties().getProperty('DRIVE_FOLDER_ID');
  if (!folderId) {
    return jsonOut_({ status: 'error', message: 'DRIVE_FOLDER_ID не задан в Script Properties' });
  }

  const folder = DriveApp.getFolderById(folderId);
  const bytes = Utilities.base64Decode(data.fileBase64);
  const blob = Utilities.newBlob(bytes, data.mimeType || 'image/jpeg',
    `${data.logId}_${data.type}_${new Date().getTime()}.jpg`);
  const file = folder.createFile(blob);

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const sheet = ss.getSheetByName('Photos');
    const photoId = 'PHOTO_' + new Date().getTime();
    sheet.appendRow([photoId, data.logId, data.type, file.getUrl(), data.timestamp]);
    return jsonOut_({ status: 'success', photoId: photoId, url: file.getUrl() });
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------
// ADMIN
// ---------------------------------------------------------------

function handleGetAdminStatus_(data) {
  const session = checkSession_(data.token);
  if (!session) return jsonOut_({ status: 'error', message: 'Сессия истекла, войдите заново' });
  if (session.role !== 'Admin') {
    return jsonOut_({ status: 'error', message: 'Доступно только администратору' });
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const logs = sheetToObjects_(ss.getSheetByName('Visits_Log'));
  const stores = sheetToObjects_(ss.getSheetByName('Stores'));
  const users = sheetToObjects_(ss.getSheetByName('Users'));

  const active = logs
    .filter(l => l.Status === 'In_Progress' || l.Status === 'Mock_Location_Flagged')
    .map(l => {
      const store = stores.find(s => s.Store_ID === l.Store_ID) || {};
      const user = users.find(u => u.User_ID === l.User_ID) || {};
      return {
        logId: l.Log_ID,
        userName: user.Name || l.User_ID,
        storeName: store.Name || l.Store_ID,
        checkInTime: l.CheckIn_Time,
        status: l.Status,
        distanceError: l.Distance_Error_Meters,
      };
    });

  return jsonOut_({ status: 'success', activeVisits: active });
}

// ---------------------------------------------------------------
// HELPERS
// ---------------------------------------------------------------

/** Google Sheets может хранить дату и как объект Date, и как обычную строку —
 * приводим к единому виду 'yyyy-MM-dd' для сравнения. */
function formatDateCell_(value) {
  if (value instanceof Date) {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return String(value).slice(0, 10);
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/** Превращает лист (первая строка — заголовки) в массив объектов */
function sheetToObjects_(sheet) {
  if (!sheet) return [];
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0];
  const result = [];
  for (let i = 1; i < values.length; i++) {
    const obj = {};
    headers.forEach((h, idx) => (obj[h] = values[i][idx]));
    result.push(obj);
  }
  return result;
}
