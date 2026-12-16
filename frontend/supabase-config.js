const SUPABASE_URL = 'https://niiodqunoflblfcgdods.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_IVE25Rqzu-lDLFayVYmhfQ_dvPIO6E5';
const POS_BILL_SAVE_TIMEOUT_MS = 15000;
const USER_MANAGEMENT_TIMEOUT_MS = 15000;
const INVITABLE_USER_ROLES = Object.freeze([
  'Manager',
  'Receptionist',
  'Inventory Clerk',
  'Chef / Kitchen Staff'
]);
window.costTrackInviteRoles = INVITABLE_USER_ROLES;
const VERIFIED_ACCOUNT_ROLES = Object.freeze([
  'Administrator',
  ...INVITABLE_USER_ROLES
]);
window.costTrackCreateAccountRoles = VERIFIED_ACCOUNT_ROLES;

window.costTrackInviteLink = Boolean(
  window.location
  && new URLSearchParams(window.location.hash.slice(1)).get('type') === 'invite'
);

window.supabaseClient = window.supabase.createClient(
  SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY,
  { auth: { autoRefreshToken: true, persistSession: true, detectSessionInUrl: true } }
);

const recordVersions = new Map();
const tableForCollection = {
  ingredients: 'ingredients',
  recipes: 'recipes',
  inventoryTransactions: 'inventory_transactions',
  inventoryBatches: 'inventory_batches',
  productionLogs: 'production_logs',
  revenueRecords: 'revenue_records',
  wasteLogs: 'waste_logs',
  preparedFoodWasteLogs: 'prepared_food_waste_logs',
  physicalCounts: 'physical_counts',
  users: 'profiles',
  reservations: 'reservations',
  restaurantTables: 'restaurant_tables',
  buffetRates: 'buffet_rates',
  chargeItems: 'pos_charge_items',
  chargeItemVariants: 'pos_charge_item_variants',
  packageTiers: 'pos_package_tiers',
  packageInclusions: 'pos_package_inclusions',
  discounts: 'pos_discounts',
  posSettings: 'pos_settings',
  shifts: 'pos_shifts',
  cashMovements: 'pos_cash_movements',
  posBills: 'pos_bills',
  billLines: 'pos_bill_lines',
  billPayments: 'pos_bill_payments',
  reservationDeposits: 'pos_reservation_deposits',
  billApprovals: 'pos_bill_approvals',
  posNotifications: 'pos_notifications',
  notifications: 'notifications',
  auditLogs: 'audit_logs'
};
const realtimeEventForCollection = Object.freeze({
  ingredients: 'inventory-updated',
  inventoryTransactions: 'inventory-updated',
  inventoryBatches: 'inventory-updated',
  physicalCounts: 'inventory-updated',
  wasteLogs: 'inventory-updated',
  posBills: 'pos-updated',
  billLines: 'pos-updated',
  billPayments: 'pos-updated',
  shifts: 'pos-updated',
  cashMovements: 'pos-updated',
  reservations: 'pos-updated',
  restaurantTables: 'pos-updated',
  reservationDeposits: 'pos-updated',
  billApprovals: 'pos-updated'
});

function publishRealtimeChange(event, eventType = 'changed', entityId) {
  const publish = window.romsRealtime?.publishChange;
  if (typeof publish !== 'function') return false;
  try {
    return publish(event, eventType, typeof entityId === 'string' ? entityId : undefined);
  } catch (error) {
    console.warn(`Socket.IO ${event} notification could not be sent.`, error);
    return false;
  }
}

function publishCollectionChange(collection, eventType = 'changed', entityId) {
  const event = realtimeEventForCollection[collection];
  if (!event) return;
  publishRealtimeChange(event, eventType, entityId);
}

function rememberVersion(collection, id, updatedAt) {
  if (updatedAt) recordVersions.set(`${collection}:${id}`, updatedAt);
}

function dateValue(value) {
  const str = String(value || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) return null;
  return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`;
}

function timeValue(value) {
  const input = String(value || '').trim();
  const twelveHour = /^([1-9]|1[0-2]):([0-5]\d)\s*(AM|PM)$/i.exec(input);
  if (twelveHour) {
    let hours = Number(twelveHour[1]) % 12;
    if (twelveHour[3].toUpperCase() === 'PM') hours += 12;
    return `${String(hours).padStart(2, '0')}:${twelveHour[2]}`;
  }
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input) ? input : null;
}

async function requestBackendApi(path, {
  method = 'GET',
  body,
  rawBody,
  contentType = 'application/json',
  timeoutLabel = 'Backend request'
} = {}) {
  const apiBaseUrl = String(window.ROMS_API_BASE_URL || '').replace(/\/+$/, '');
  if (!apiBaseUrl) throw new Error('The ROMS backend API is not configured.');

  const { data: sessionData, error: sessionError } = await window.supabaseClient.auth.getSession();
  throwIfError(sessionError);
  const token = sessionData?.session?.access_token;
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('Sign in again before using this operation.');
  }

  const controller = new AbortController();
  let timedOut = false;
  let timeoutId;
  try {
    const request = fetch(`${apiBaseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': contentType
      },
      ...(rawBody !== undefined
        ? { body: rawBody }
        : body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal
    });
    const timeout = new Promise((resolve, reject) => {
      timeoutId = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error(`${timeoutLabel} timed out after 15 seconds.`));
      }, POS_BILL_SAVE_TIMEOUT_MS);
    });
    const response = await Promise.race([request, timeout]);
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error('The backend API returned an invalid response.');
    }
    if (!response.ok) {
      const error = new Error(typeof result?.error === 'string'
        ? result.error
        : typeof result?.message === 'string'
          ? result.message
        : 'The backend request could not be completed.');
      if (typeof result?.code === 'string') error.code = result.code;
      throw error;
    }
    return result;
  } catch (error) {
    if (timedOut) {
      throw new Error(`${timeoutLabel} timed out after 15 seconds. Retry the operation.`);
    }
    if (error?.name === 'AbortError') {
      throw new Error('The backend request was cancelled.');
    }
    if (error instanceof TypeError) {
      throw new Error('Could not reach the ROMS backend. Start the API and try again.');
    }
    throw error;
  } finally {
    window.clearTimeout(timeoutId);
  }
}

function mapDatabaseRecord(collection, row) {
  if (collection === 'auditLogs') {
    return {
      id: row.id,
      actorId: row.actor_id,
      tableName: row.table_name,
      recordId: row.record_id,
      action: row.action,
      occurredAt: row.occurred_at
    };
  }
  const updatedAt = row.updated_at;
  if (collection === 'users') {
    rememberVersion(collection, row.id, updatedAt);
    return {
      id: row.id,
      name: row.full_name,
      email: row.email,
      role: row.role,
      accountStatus: row.account_status,
      updatedAt: row.updated_at || null
    };
  }
  rememberVersion(collection, row.id, updatedAt);
  if (collection === 'recipes') {
    return {
      id: row.id, name: row.name, category: row.category,
      menuPrice: Number(row.menu_price || 0),
      wastage: row.wastage == null ? null : Number(row.wastage),
      batchYield: Number(row.batch_yield || 30),
      prepTarget: Number(row.prep_target || 30),
      prepNotes: row.prep_notes || '',
      isActive: row.is_active !== false,
      ingredients: (row.recipe_ingredients || row.ingredients || []).map(line => ({
        ingredientId: line.ingredient_id, quantity: Number(line.quantity)
      }))
    };
  }
  if (collection === 'inventoryTransactions') {
    return {
      id: row.id, ingredientId: row.ingredient_id, quantity: Number(row.quantity),
      unitCost: Number(row.unit_cost), date: row.transaction_date,
      type: row.transaction_type, note: row.note || '',
      supplierName: row.supplier_name || '', invoiceNumber: row.invoice_number || '',
      invoiceDate: row.invoice_date || '', batchCode: row.batch_code || '',
      expirationDate: row.expiration_date || ''
    };
  }
  if (collection === 'inventoryBatches') {
    return {
      id: row.id, productId: row.product_id, batchCode: row.batch_code || '',
      quantityRemaining: Number(row.quantity_remaining || 0),
      expirationDate: row.expiration_date || '', receivedDate: row.received_date,
      status: row.status || 'Active', createdAt: row.created_at || null,
      updatedAt: row.updated_at || null
    };
  }
  if (collection === 'notifications') {
    return {
      id: row.id, type: row.type, severity: row.severity, message: row.message,
      targetRoles: Array.isArray(row.target_roles) ? row.target_roles : [],
      referenceType: row.reference_type || '', referenceId: row.reference_id || '',
      isRead: Boolean(row.is_read), isResolved: Boolean(row.is_resolved),
      dedupeKey: row.dedupe_key || '', createdAt: row.created_at || null,
      resolvedAt: row.resolved_at || null
    };
  }
  if (collection === 'productionLogs') {
    return {
      id: row.id, recipeId: row.recipe_id, quantity: Number(row.quantity),
      coversProduced: row.covers_produced == null ? null : Number(row.covers_produced),
      batchCostSnapshot: row.batch_cost_snapshot == null ? null : Number(row.batch_cost_snapshot),
      costSnapshotAt: row.cost_snapshot_at || null,
      date: row.production_date, mode: row.mode
    };
  }
  if (collection === 'wasteLogs') {
    return {
      id: row.id, ingredientId: row.ingredient_id, quantity: Number(row.quantity),
      reason: row.reason, date: row.waste_date, productionLogId: row.production_log_id || null,
      recordedAt: row.recorded_at || null, recordedBy: row.recorded_by || null, notes: row.notes || ''
    };
  }
  if (collection === 'preparedFoodWasteLogs') {
    return {
      id: row.id, dishName: row.dish_name, productionBatchId: row.production_batch_id || null,
      productionBatchLabel: row.production_batch_label || '', quantity: Number(row.quantity),
      reason: row.reason, date: row.waste_date, recordedAt: row.recorded_at || null,
      recordedBy: row.recorded_by || null, notes: row.notes || ''
    };
  }
  if (collection === 'physicalCounts') {
    return { id: row.id, ingredientId: row.ingredient_id, expected: Number(row.expected), actual: Number(row.actual), date: row.count_date };
  }
  if (collection === 'revenueRecords') {
    return window.CostTrackLogic.createRevenueRecord({
      id: row.id, business_date: row.business_date, meal_period: row.meal_period,
      reservation_id: row.reservation_id,
      adult_customers: row.adult_customers, adult_rate: Number(row.adult_rate),
      child_customers: row.child_customers, child_rate: Number(row.child_rate),
      senior_pwd_customers: row.senior_pwd_customers, senior_pwd_rate: Number(row.senior_pwd_rate),
      status: row.status, remarks: row.remarks, recorded_by: row.recorded_by,
      recorded_at: row.recorded_at, last_edited_by: row.last_edited_by,
      last_edited_at: row.last_edited_at, edit_reason: row.edit_reason,
      voided_by: row.voided_by, void_reason: row.void_reason, voided_at: row.voided_at
    });
  }
  if (collection === 'reservations') {
    return {
      id: row.id, name: row.name, email: row.email, phone: row.phone,
      date: row.reservation_date, time: row.reservation_time, guests: row.guests,
      adults: row.adults, seniorPwdCount: Number(row.senior_pwd_count || 0),
      children: row.children, source: row.source || '', occasion: row.occasion,
      status: row.status, preference: row.preference, request: row.request,
      createdAt: row.created_at || null,
      table: row.table_id, type: row.type, seatedAt: row.seated_at, completedAt: row.completed_at,
      actualCovers: row.actual_covers, correctionReason: row.last_correction_reason || '',
      packageChargeItemId: row.package_charge_item_id || '',
      packageTierId: row.package_tier_id || '',
      packagePaxCount: row.package_pax_count == null ? '' : Number(row.package_pax_count),
      packageOverrideReason: row.package_override_reason || ''
    };
  }
  if (collection === 'restaurantTables') {
    return {
      id: row.id, seats: row.seats, tableType: row.table_type || 'Unassigned',
      area: row.area || 'Unassigned', status: row.status,
      x: Number(row.x), y: Number(row.y), guest: row.guest, updatedAt: row.updated_at || null
    };
  }
  if (collection === 'buffetRates') {
    return { id: row.id, mealPeriod: row.meal_period, dayType: row.day_type,
      adultRate: Number(row.adult_rate), childRate: Number(row.child_rate),
      seniorPwdRate: Number(row.senior_pwd_rate), effectiveFrom: row.effective_from,
      effectiveTo: row.effective_to, isActive: row.is_active };
  }
  if (collection === 'chargeItems') {
    return {
      id: row.id, code: row.code, name: row.name, type: row.type,
      category: row.category || 'General', unitPrice: Number(row.unit_price || 0),
      defaultQuantity: Number(row.default_quantity || 1), isActive: Boolean(row.is_active),
      isFoodRevenue: Boolean(row.is_food_revenue), isPackage: Boolean(row.is_package),
      requiresApproval: Boolean(row.requires_approval), notes: row.notes || ''
    };
  }
  if (collection === 'chargeItemVariants') {
    return {
      id: row.id, chargeItemId: row.charge_item_id, variantName: row.variant_name,
      unitPrice: Number(row.unit_price || 0), isActive: Boolean(row.is_active),
      notes: row.notes || ''
    };
  }
  if (collection === 'packageTiers') {
    return {
      id: row.id, code: row.code, name: row.name, defaultMealPeriod: row.default_meal_period,
      basePrice: Number(row.base_price || 0), isActive: Boolean(row.is_active),
      notes: row.notes || ''
    };
  }
  if (collection === 'packageInclusions') {
    return {
      id: row.id, packageTierId: row.package_tier_id, chargeItemId: row.charge_item_id,
      quantity: Number(row.quantity || 0), isIncluded: Boolean(row.is_included), notes: row.notes || ''
    };
  }
  if (collection === 'discounts') {
    return {
      id: row.id, code: row.code, name: row.name, discountType: row.discount_type,
      value: Number(row.value || 0), minimumAmount: Number(row.minimum_amount || 0),
      appliesTo: row.applies_to || 'bill', isActive: Boolean(row.is_active), notes: row.notes || ''
    };
  }
  if (collection === 'posSettings') {
    return {
      id: row.id, key: row.setting_key, value: row.setting_value, type: row.setting_type,
      description: row.description || '', isSystem: Boolean(row.is_system), updatedAt: row.updated_at
    };
  }
  if (collection === 'shifts') {
    return {
      id: row.id, code: row.shift_code, openedBy: row.opened_by, openedAt: row.opened_at,
      closedAt: row.closed_at, status: row.status, openingFloat: Number(row.opening_float || 0),
      cashSales: Number(row.cash_sales || 0), cardSales: Number(row.card_sales || 0),
      declaredCash: Number(row.declared_cash || 0), expectedCash: row.expected_cash == null ? null : Number(row.expected_cash),
      cashVariance: row.cash_variance == null ? null : Number(row.cash_variance),
      closedBy: row.closed_by || null, notes: row.notes || ''
    };
  }
  if (collection === 'cashMovements') {
    return {
      id: row.id, shiftId: row.shift_id, movementType: row.movement_type, amount: Number(row.amount || 0),
      reason: row.reason || '', reference: row.reference || '', createdBy: row.created_by,
      idempotencyKey: row.idempotency_key || '', createdAt: row.created_at
    };
  }
  if (collection === 'posBills') {
    return {
      id: row.id, billNumber: row.bill_number, reservationId: row.reservation_id,
      shiftId: row.shift_id || null, tableId: row.table_id || null,
      customerName: row.customer_name || '', status: row.status, subtotal: Number(row.subtotal || 0),
      serviceCharge: Number(row.service_charge || 0), discountTotal: Number(row.discount_total || 0),
      depositTotal: Number(row.deposit_total || 0), paidTotal: Number(row.paid_total || 0),
      balanceDue: Number(row.balance_due || 0), notes: row.notes || '', printedTitle: row.printed_title || '',
      adultCount: Number(row.adult_count || 0), seniorCount: Number(row.senior_count || 0),
      kidsCount: Number(row.kids_count || 0), compedCount: Number(row.comped_count || 0),
      adultRate: Number(row.adult_rate_snapshot || 0), seniorRate: Number(row.senior_rate_snapshot || 0),
      kidsRate: Number(row.kids_rate_snapshot || 0), discountId: row.discount_id || '',
      discountReason: row.discount_reason || '', foodRevenueTotal: Number(row.food_revenue_total || 0),
      nonFoodRevenueTotal: Number(row.non_food_revenue_total || 0), customersServed: Number(row.customers_served || 0),
      closedAt: row.closed_at || null, closedBy: row.closed_by || null,
      voidedAt: row.voided_at || null, voidedBy: row.voided_by || null, voidReason: row.void_reason || '',
      createdBy: row.created_by || null, createdAt: row.created_at, updatedAt: row.updated_at
    };
  }
  if (collection === 'billLines') {
    return {
      id: row.id, billId: row.bill_id, chargeItemId: row.charge_item_id, packageTierId: row.package_tier_id,
      description: row.description, quantity: Number(row.quantity || 0), unitPrice: Number(row.unit_price || 0),
      lineType: row.line_type, foodRevenueAmount: Number(row.food_revenue_amount || 0),
      nonFoodRevenueAmount: Number(row.non_food_revenue_amount || 0),
      isFoodRevenueSnapshot: Boolean(row.is_food_revenue_snapshot), isVoided: Boolean(row.is_voided),
      voidReason: row.void_reason || ''
    };
  }
  if (collection === 'billPayments') {
    return {
      id: row.id, billId: row.bill_id, paymentMethod: row.payment_method, amount: Number(row.amount || 0),
      tenderedAmount: Number(row.tendered_amount || 0), changeAmount: Number(row.change_amount || 0),
      idempotencyKey: row.idempotency_key || '', referenceNo: row.reference_no || '',
      shiftId: row.shift_id || null, reservationDepositId: row.reservation_deposit_id || null,
      paidBy: row.paid_by || '', paidAt: row.paid_at || null
    };
  }
  if (collection === 'reservationDeposits') {
    return {
      id: row.id, reservationId: row.reservation_id, billId: row.bill_id, amount: Number(row.amount || 0),
      paymentMethod: row.payment_method, status: row.status, notes: row.notes || '',
      receiptAmount: Number(row.receipt_amount || 0), receivedShiftId: row.received_shift_id || null,
      parentDepositId: row.parent_deposit_id || null, createdBy: row.created_by, createdAt: row.created_at
    };
  }
  if (collection === 'billApprovals') {
    return {
      id: row.id, billId: row.bill_id, requestType: row.request_type, status: row.status,
      discountId: row.discount_id || '', requestReason: row.request_reason,
      requestedBy: row.requested_by, requestedAt: row.requested_at,
      decidedBy: row.decided_by || null, decidedAt: row.decided_at || null,
      decisionReason: row.decision_reason || ''
    };
  }
  if (collection === 'posNotifications') {
    return {
      id: row.id, type: row.notification_type, sourceType: row.source_type,
      sourceId: row.source_id, targetRole: row.target_role, title: row.title,
      message: row.message, createdAt: row.created_at, readAt: row.read_at || null
    };
  }
  return {
    id: row.id, name: row.name, category: row.category, unit: row.unit,
    cost: row.cost == null ? null : Number(row.cost), stock: Number(row.stock), minimum: Number(row.minimum),
    preferredSupplier: row.preferred_supplier || '', trackExpiry: Boolean(row.track_expiry),
    shelfLifeDays: row.shelf_life_days == null ? null : Number(row.shelf_life_days), notes: row.notes || '',
    isActive: row.is_active !== false, updatedAt: row.updated_at
  };
}

function mapApplicationRecord(collection, record) {
  if (collection === 'ingredients') return {
    id: record.id, name: record.name, category: record.category, unit: record.unit,
    cost: record.cost, stock: record.stock, minimum: record.minimum,
    preferred_supplier: record.preferredSupplier || '', track_expiry: record.trackExpiry === true,
    shelf_life_days: record.shelfLifeDays == null ? null : Number(record.shelfLifeDays),
    notes: record.notes || ''
  };
  if (collection === 'recipes') return {
    id: record.id, name: record.name, category: record.category,
    menu_price: record.menuPrice ?? 0,
    wastage: record.wastage,
    batch_yield: record.batchYield, prep_target: record.prepTarget,
    prep_notes: record.prepNotes || '', is_active: record.isActive !== false,
    ingredients: record.ingredients
  };
  if (collection === 'inventoryTransactions') return {
    id: record.id, ingredient_id: record.ingredientId, quantity: record.quantity,
    unit_cost: record.unitCost, transaction_date: dateValue(record.date),
    transaction_type: record.type, note: record.note || '',
    supplier_name: record.supplierName || '', invoice_number: record.invoiceNumber || '',
    invoice_date: record.invoiceDate ? dateValue(record.invoiceDate) : null,
    batch_code: record.batchCode || null,
    expiration_date: record.expirationDate ? dateValue(record.expirationDate) : null
  };
  if (collection === 'inventoryBatches') return {
    id: record.id, product_id: record.productId, batch_code: record.batchCode || '',
    quantity_remaining: Number(record.quantityRemaining || 0),
    expiration_date: record.expirationDate ? dateValue(record.expirationDate) : null,
    received_date: dateValue(record.receivedDate), status: record.status || 'Active'
  };
  if (collection === 'productionLogs') return { id: record.id, recipe_id: record.recipeId, quantity: record.quantity, covers_produced: record.coversProduced == null ? null : record.coversProduced, production_date: dateValue(record.date), mode: record.mode };
  if (collection === 'wasteLogs') return {
    id: record.id, ingredient_id: record.ingredientId, quantity: record.quantity,
    reason: record.reason, production_log_id: record.productionLogId || null,
    notes: record.notes || ''
  };
  if (collection === 'preparedFoodWasteLogs') return {
    id: record.id, dish_name: String(record.dishName || '').trim(),
    production_batch_id: record.productionBatchId || null,
    quantity: Number(record.quantity), reason: record.reason,
    waste_date: dateValue(record.date), notes: record.notes || ''
  };
  if (collection === 'physicalCounts') return { id: record.id, ingredient_id: record.ingredientId, expected: record.expected, actual: record.actual, count_date: dateValue(record.date) };
  if (collection === 'revenueRecords') return {
    id: record.id, business_date: dateValue(record.business_date), meal_period: record.meal_period,
    reservation_id: record.reservation_id || null,
    adult_customers: record.adult_customers, adult_rate: record.adult_rate,
    child_customers: record.child_customers, child_rate: record.child_rate,
    senior_pwd_customers: record.senior_pwd_customers, senior_pwd_rate: record.senior_pwd_rate,
    status: record.status, remarks: record.remarks || '', recorded_by: record.recorded_by || '',
    recorded_at: record.recorded_at || new Date().toISOString(), last_edited_by: record.last_edited_by || '',
    last_edited_at: record.last_edited_at || null, edit_reason: record.edit_reason || '',
    voided_by: record.voided_by || '', void_reason: record.void_reason || '', voided_at: record.voided_at || null
  };
  if (collection === 'reservations') return {
    id: record.id, name: record.name, email: record.email || '', phone: record.phone || '',
    created_at: record.createdAt || new Date().toISOString(),
    reservation_date: dateValue(record.date), reservation_time: timeValue(record.time), guests: Number(record.guests || 0),
    adults: record.adults === undefined ? Number(record.guests || 0) : Number(record.adults),
    senior_pwd_count: Number(record.seniorPwdCount || 0), children: Number(record.children || 0),
    source: record.source || null,
    occasion: record.occasion || '', status: record.status || 'Pending', preference: record.preference || '',
    request: record.request || record.requests || '', table_id: record.table || null,
    type: record.type || 'Reservation', seated_at: record.seatedAt || null, completed_at: record.completedAt || null,
    actual_covers: record.actualCovers == null ? null : record.actualCovers,
    last_correction_reason: record.correctionReason || '',
    package_charge_item_id: record.packageChargeItemId || null,
    package_tier_id: record.packageTierId || null,
    package_pax_count: record.packagePaxCount === '' || record.packagePaxCount == null ? null : Number(record.packagePaxCount),
    package_override_reason: record.packageOverrideReason || ''
  };
  if (collection === 'restaurantTables') return {
    id: record.id, seats: record.seats,
    table_type: record.tableType || 'Unassigned',
    area: record.area || 'Unassigned',
    status: record.status, x: record.x, y: record.y, guest: record.guest || ''
  };
  if (collection === 'buffetRates') return {
    id: record.id, meal_period: record.mealPeriod, day_type: record.dayType,
    adult_rate: record.adultRate, child_rate: record.childRate, senior_pwd_rate: record.seniorPwdRate,
    effective_from: dateValue(record.effectiveFrom), effective_to: record.effectiveTo ? dateValue(record.effectiveTo) : null,
    is_active: record.isActive !== false
  };
  if (collection === 'chargeItems') return {
    id: record.id, code: record.code || record.id, name: record.name || '', type: record.type || 'other',
    category: record.category || 'General', unit_price: Number(record.unitPrice || 0),
    default_quantity: Number(record.defaultQuantity || 1), is_active: record.isActive !== false,
    is_food_revenue: record.isFoodRevenue !== false, is_package: Boolean(record.isPackage),
    requires_approval: Boolean(record.requiresApproval), notes: record.notes || ''
  };
  if (collection === 'chargeItemVariants') return {
    id: record.id, charge_item_id: record.chargeItemId, variant_name: record.variantName || '',
    unit_price: Number(record.unitPrice || 0), is_active: record.isActive !== false,
    notes: record.notes || ''
  };
  if (collection === 'packageTiers') return {
    id: record.id, code: record.code || record.id, name: record.name || '', default_meal_period: record.defaultMealPeriod || 'All Day',
    base_price: Number(record.basePrice || 0), is_active: record.isActive !== false,
    notes: record.notes || ''
  };
  if (collection === 'packageInclusions') return {
    id: record.id, package_tier_id: record.packageTierId || null, charge_item_id: record.chargeItemId || null,
    quantity: Number(record.quantity || 0), is_included: record.isIncluded !== false, notes: record.notes || ''
  };
  if (collection === 'discounts') return {
    id: record.id, code: record.code || record.id, name: record.name || '', discount_type: record.discountType || 'percent',
    value: Number(record.value || 0), minimum_amount: Number(record.minimumAmount || 0),
    applies_to: record.appliesTo || 'bill', is_active: record.isActive !== false, notes: record.notes || ''
  };
  if (collection === 'posSettings') return {
    id: record.id, setting_key: record.key || record.id, setting_value: String(record.value ?? ''),
    setting_type: record.type || 'text', description: record.description || '', is_system: Boolean(record.isSystem)
  };
  if (collection === 'shifts') return {
    id: record.id, shift_code: record.code || record.id, opened_by: record.openedBy || null, opened_at: record.openedAt || new Date().toISOString(),
    closed_at: record.closedAt || null, status: record.status || 'Open', opening_float: Number(record.openingFloat || 0),
    cash_sales: Number(record.cashSales || 0), card_sales: Number(record.cardSales || 0),
    declared_cash: Number(record.declaredCash || 0), notes: record.notes || ''
  };
  if (collection === 'cashMovements') return {
    id: record.id, shift_id: record.shiftId || null, movement_type: record.movementType || 'adjustment',
    amount: Number(record.amount || 0), reason: record.reason || '', reference: record.reference || '',
    created_by: record.createdBy || null, created_at: record.createdAt || new Date().toISOString()
  };
  if (collection === 'posBills') return {
    id: record.id, bill_number: record.billNumber || record.id, reservation_id: record.reservationId || null,
    customer_name: record.customerName || '', status: record.status || 'Open', subtotal: Number(record.subtotal || 0),
    service_charge: Number(record.serviceCharge || 0), discount_total: Number(record.discountTotal || 0),
    deposit_total: Number(record.depositTotal || 0), paid_total: Number(record.paidTotal || 0),
    balance_due: Number(record.balanceDue || 0), notes: record.notes || '', printed_title: record.printedTitle || 'BILLING STATEMENT (not an official receipt)',
    created_at: record.createdAt || new Date().toISOString(), updated_at: record.updatedAt || new Date().toISOString()
  };
  if (collection === 'billLines') return {
    id: record.id, bill_id: record.billId, charge_item_id: record.chargeItemId || null, package_tier_id: record.packageTierId || null,
    description: record.description || '', quantity: Number(record.quantity || 0), unit_price: Number(record.unitPrice || 0),
    line_type: record.lineType || 'charge_item', food_revenue_amount: Number(record.foodRevenueAmount || 0),
    non_food_revenue_amount: Number(record.nonFoodRevenueAmount || 0), is_voided: Boolean(record.isVoided), void_reason: record.voidReason || ''
  };
  if (collection === 'billPayments') return {
    id: record.id, bill_id: record.billId, payment_method: record.paymentMethod || 'cash', amount: Number(record.amount || 0),
    reference_no: record.referenceNo || '', paid_by: record.paidBy || '', paid_at: record.paidAt || new Date().toISOString()
  };
  if (collection === 'reservationDeposits') return {
    id: record.id, reservation_id: record.reservationId || null, bill_id: record.billId || null, amount: Number(record.amount || 0),
    payment_method: record.paymentMethod || 'cash', status: record.status || 'Outstanding', created_at: record.createdAt || new Date().toISOString()
  };
  return { id: record.id, name: record.name, category: record.category, unit: record.unit, cost: record.cost, stock: record.stock, minimum: record.minimum };
}

function throwIfError(error) {
  if (error) throw new Error(error.message || 'The database operation failed.');
}

async function loadActiveProductCategories(client = window.supabaseClient) {
  const { data, error } = await client
    .from('product_categories')
    .select('name')
    .eq('is_active', true)
    .order('name');
  throwIfError(error);
  return (data || []).map(item => item.name);
}

async function throwInvitationError(error, fallbackMessage = 'The invitation could not be sent.') {
  let message = error.message || fallbackMessage;
  let code = '';
  if (error.context && typeof error.context.clone === 'function') {
    try {
      const responseBody = await error.context.clone().json();
      if (typeof responseBody?.message === 'string') message = responseBody.message;
      else if (typeof responseBody?.error === 'string') message = responseBody.error;
      if (typeof responseBody?.code === 'string') code = responseBody.code;
    } catch {
      message = error.message || fallbackMessage;
    }
  }
  const surfacedError = new Error(message);
  if (code) surfacedError.code = code;
  throw surfacedError;
}

async function withSaveTimeout(requestFactory, label, timeoutMs = POS_BILL_SAVE_TIMEOUT_MS) {
  const controller = new AbortController();
  let timeoutId;
  try {
    const request = requestFactory(controller.signal);
    const timeout = new Promise((resolve, reject) => {
      timeoutId = window.setTimeout(() => {
        controller.abort();
        reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)} seconds.`));
      }, timeoutMs);
    });
    return await Promise.race([request, timeout]);
  } finally {
    window.clearTimeout(timeoutId);
  }
}

function abortableRequest(request, signal) {
  return typeof request?.abortSignal === 'function' ? request.abortSignal(signal) : request;
}

function invokeUserManagementFunction(body, label) {
  return requestBackendApi('/api/admin/user-management', {
    method: 'POST',
    body,
    timeoutLabel: label
  });
}

window.supabaseRecord = {
  async createFaceLoginChallenge() {
    const { data, error } = await withSaveTimeout(
      signal => window.supabaseClient.functions.invoke('face-login', {
        body: { action: 'challenge' },
        signal
      }),
      'Face challenge',
      USER_MANAGEMENT_TIMEOUT_MS
    );
    if (error?.name === 'FunctionsFetchError') {
      throw new Error('Could not reach the face sign-in service. Use your password instead.');
    }
    if (error) await throwInvitationError(error, 'A face sign-in challenge could not be created.');
    const allowedActions = new Set(['left', 'right']);
    if (
      !data
      || typeof data.challenge_id !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.challenge_id)
      || !Array.isArray(data.actions)
      || data.actions.length !== 2
      || data.actions.some(action => !allowedActions.has(action))
      || new Set(data.actions).size !== data.actions.length
      || typeof data.expires_at !== 'string'
      || !Number.isFinite(Date.parse(data.expires_at))
    ) {
      throw new Error('The face sign-in service returned an invalid challenge.');
    }
    return {
      challengeId: data.challenge_id,
      actions: [...data.actions],
      expiresAt: data.expires_at
    };
  },
  async faceLogin(descriptor, challengeId, challengeResponse) {
    if (
      !Array.isArray(descriptor)
      || descriptor.length !== 128
      || descriptor.some(value => typeof value !== 'number' || !Number.isFinite(value) || value < -1 || value > 1)
    ) {
      throw new TypeError('A valid face scan is required.');
    }
    if (
      typeof challengeId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(challengeId)
      || !challengeResponse
      || typeof challengeResponse !== 'object'
      || !Array.isArray(challengeResponse.steps)
    ) {
      throw new TypeError('A valid server-issued face challenge is required.');
    }
    const { data, error } = await withSaveTimeout(
      signal => window.supabaseClient.functions.invoke('face-login', {
        body: {
          action: 'verify',
          challenge_id: challengeId,
          descriptor,
          challenge_response: challengeResponse
        },
        signal
      }),
      'Face sign-in',
      USER_MANAGEMENT_TIMEOUT_MS
    );
    if (error?.name === 'FunctionsFetchError') {
      throw new Error('Could not reach the face sign-in service. Check your connection and confirm the face-login Edge Function is deployed with JWT verification disabled.');
    }
    if (error) await throwInvitationError(error, 'Face sign-in failed. Use your password instead.');
    if (!data || typeof data.token_hash !== 'string' || data.token_hash.length < 20 || data.token_hash.length > 256) {
      throw new Error('The face sign-in service returned an invalid response.');
    }
    return { tokenHash: data.token_hash };
  },
  async checkFaceRegistration(descriptor) {
    if (
      !Array.isArray(descriptor)
      || descriptor.length !== 128
      || descriptor.some(value => typeof value !== 'number' || !Number.isFinite(value) || value < -1 || value > 1)
    ) {
      throw new TypeError('A valid face scan is required.');
    }
    const data = await invokeUserManagementFunction({
      action: 'check_face',
      descriptor
    }, 'Face registration check');
    if (!data || data.registered !== false) {
      throw new Error('The face registration service returned an invalid response.');
    }
    return data;
  },
  async inviteUser({ email, fullName, role, verificationRecord = null }) {
    if (typeof fullName !== 'string' || !fullName.trim() || fullName.trim().length > 160) {
      throw new TypeError('Full name must be between 1 and 160 characters.');
    }
    if (typeof email !== 'string' || !email.trim()) {
      throw new TypeError('A valid email address is required.');
    }
    if (!INVITABLE_USER_ROLES.includes(role)) {
      throw new TypeError('A valid staff role is required.');
    }
    const body = {
      action: 'invite',
      email: email.trim().toLowerCase(),
      full_name: fullName.trim(),
      role
    };
    if (verificationRecord !== null) body.verification_record = verificationRecord;
    const data = await invokeUserManagementFunction(
      body,
      'Invitation request'
    );
    if (
      !data
      || typeof data.invitation_id !== 'string'
      || data.status !== 'Pending'
      || (verificationRecord !== null && typeof data.verification_record_id !== 'string')
    ) {
      throw new Error('The invitation service returned an invalid response.');
    }
    return data;
  },
  async createUserAccount({ email, fullName, role, password, verificationRecord }) {
    if (typeof fullName !== 'string' || !fullName.trim() || fullName.trim().length > 160) {
      throw new TypeError('Full name must be between 1 and 160 characters.');
    }
    if (typeof email !== 'string' || !email.trim()) {
      throw new TypeError('A valid email address is required.');
    }
    if (!VERIFIED_ACCOUNT_ROLES.includes(role)) {
      throw new TypeError('A valid staff role is required.');
    }
    if (typeof password !== 'string' || password.length < 8 || password.length > 72) {
      throw new TypeError('Password must be between 8 and 72 characters.');
    }
    if (!verificationRecord || typeof verificationRecord !== 'object') {
      throw new TypeError('Successful ID and face verification is required.');
    }
    const data = await invokeUserManagementFunction({
      action: 'create_account',
      email: email.trim().toLowerCase(),
      full_name: fullName.trim(),
      role,
      password,
      verification_record: verificationRecord
    }, 'Account creation');
    if (
      !data
      || typeof data.profile_id !== 'string'
      || typeof data.verification_record_id !== 'string'
      || data.status !== 'Active'
    ) {
      throw new Error('The account service returned an invalid response.');
    }
    return data;
  },
  async uploadVerificationEvidence({ idImage, selfie }) {
    const allowedTypes = ['image/jpeg', 'image/png'];
    const isValidImage = image => image
      && typeof image.size === 'number'
      && image.size > 0
      && image.size <= 5 * 1024 * 1024
      && allowedTypes.includes(image.type);
    if (!isValidImage(idImage) || !isValidImage(selfie)) {
      throw new TypeError('Choose valid JPG or PNG ID and selfie images under 5 MB each.');
    }

    const { data: userData, error: userError } = await window.supabaseClient.auth.getUser();
    if (userError) throw userError;
    const actorId = userData.user?.id;
    const folderId = globalThis.crypto?.randomUUID?.();
    if (!actorId || !folderId) {
      throw new Error('A secure Administrator session is required to upload verification evidence.');
    }

    const paths = [];
    const files = [idImage, selfie];
    const uploaded = [];
    try {
      for (let index = 0; index < files.length; index += 1) {
        const kind = index === 0 ? 'id' : 'selfie';
        const result = await requestBackendApi(
          `/api/admin/verification-evidence/${folderId}/${kind}`,
          {
            method: 'POST',
            rawBody: files[index],
            contentType: files[index].type,
            timeoutLabel: 'Verification image upload'
          }
        );
        if (typeof result?.path !== 'string'
          || !result.path.startsWith(`${actorId}/${folderId}/`)) {
          throw new Error('The backend returned an invalid verification evidence path.');
        }
        paths.push(result.path);
        uploaded.push(result.path);
      }
    } catch (error) {
      if (uploaded.length) {
        try {
          await this.removeVerificationEvidence(uploaded);
        } catch (cleanupError) {
          console.error('A partial verification image upload could not be removed.', cleanupError);
          throw new Error('A verification image upload failed and partial evidence cleanup needs Administrator review.');
        }
      }
      throw new Error(`Verification images could not be uploaded securely: ${error.message || 'storage request failed'}`);
    }
    return {
      id_image_path: paths[0],
      selfie_path: paths[1]
    };
  },
  async removeVerificationEvidence(paths) {
    if (!Array.isArray(paths) || paths.length === 0) return;
    const { data: userData, error: userError } = await window.supabaseClient.auth.getUser();
    if (userError) throw userError;
    const actorId = userData.user?.id;
    if (!actorId || paths.some(path =>
      typeof path !== 'string'
      || !path.startsWith(`${actorId}/`)
      || path.split('/').includes('..')
    )) {
      throw new TypeError('Only this Administrator’s verification evidence can be removed.');
    }
    const result = await requestBackendApi('/api/admin/verification-evidence', {
      method: 'DELETE',
      body: { paths },
      timeoutLabel: 'Verification image cleanup'
    });
    if (!result || result.removedCount !== paths.length) {
      throw new Error('The backend returned an invalid verification cleanup result.');
    }
  },
  async setUserAccountStatus(userId, accountStatus, reason = '') {
    if (typeof userId !== 'string' || !userId.trim()) {
      throw new TypeError('A user account is required.');
    }
    if (!['Active', 'Deactivated'].includes(accountStatus)) {
      throw new TypeError('A valid user account status is required.');
    }
    if (typeof reason !== 'string' || reason.length > 500) {
      throw new TypeError('The account status reason must be 500 characters or fewer.');
    }
    if (accountStatus === 'Deactivated' && !reason.trim()) {
      throw new TypeError('A reason is required to deactivate a user.');
    }
    const action = accountStatus === 'Deactivated' ? 'deactivate' : 'reactivate';
    const data = await invokeUserManagementFunction(
      { action, user_id: userId, reason: reason.trim() },
      'Account status update'
    );
    if (!data || data.status !== accountStatus) {
      throw new Error('The account management service returned an invalid response.');
    }
    return data;
  },
  async removeUserAccount(userId) {
    if (typeof userId !== 'string' || !userId.trim()) {
      throw new TypeError('A user account is required.');
    }
    const data = await invokeUserManagementFunction(
      { action: 'remove_user', user_id: userId },
      'Account removal'
    );
    if (!data || data.user_id !== userId || data.status !== 'Removed' || data.auth_removed !== true) {
      throw new Error('The account management service returned an invalid removal response.');
    }
    return data;
  },
  async resendUserInvitation(invitationId) {
    if (typeof invitationId !== 'string' || !invitationId.trim()) {
      throw new TypeError('An invitation is required.');
    }
    const data = await invokeUserManagementFunction(
      { action: 'resend', invitation_id: invitationId },
      'Invitation resend'
    );
    if (
      !data
      || data.invitation_id !== invitationId
      || data.status !== 'Pending'
      || typeof data.expires_at !== 'string'
    ) {
      throw new Error('The invitation management service returned an invalid resend response.');
    }
    return data;
  },
  async cancelUserInvitation(invitationId) {
    if (typeof invitationId !== 'string' || !invitationId.trim()) {
      throw new TypeError('An invitation is required.');
    }
    const data = await invokeUserManagementFunction(
      { action: 'cancel', invitation_id: invitationId },
      'Invitation cancellation'
    );
    if (
      !data
      || data.status !== 'Cancelled'
      || typeof data.account_removed !== 'boolean'
      || (data.account_blocked !== undefined && typeof data.account_blocked !== 'boolean')
    ) {
      throw new Error('The invitation management service returned an invalid response.');
    }
    return data;
  },
  async loadUserInvites() {
    const { data, error } = await withSaveTimeout(
      signal => abortableRequest(
        window.supabaseClient
          .from('user_invites')
          .select('id,email,full_name,role,status,invited_at,accepted_at,expires_at,invited_by')
          .order('invited_at', { ascending: false }),
        signal
      ),
      'Invitation history load',
      USER_MANAGEMENT_TIMEOUT_MS
    );
    throwIfError(error);
    if (!Array.isArray(data) || data.some(invite =>
      !invite
      || typeof invite.id !== 'string'
      || typeof invite.email !== 'string'
      || typeof invite.full_name !== 'string'
      || typeof invite.role !== 'string'
      || !['Pending', 'Accepted', 'Expired', 'Cancelled'].includes(invite.status)
      || typeof invite.invited_at !== 'string'
      || typeof invite.invited_by !== 'string'
      || typeof invite.expires_at !== 'string'
      || Number.isNaN(new Date(invite.expires_at).getTime())
      || (invite.accepted_at !== null && typeof invite.accepted_at !== 'string')
    )) {
      throw new Error('The database returned invalid invitation history.');
    }
    return data;
  },
  async loadVerificationRecords(search = '') {
    const normalizedSearch = String(search || '').trim();
    let query = window.supabaseClient
      .from('verification_records')
      .select([
        'id',
        'applicant_name',
        'id_type',
        'id_number_masked',
        'ocr_summary',
        'face_scan_passed',
        'face_match_score',
        'face_match_result',
        'override_used',
        'override_reason',
        'verified_by',
        'verified_at',
        'role_assigned',
        'assigned_by',
        'assigned_at',
        'invitation_id',
        'profile_id',
        'id_image_path',
        'selfie_path',
        'consent_given',
        'consent_at',
        'final_status',
        'created_at',
        'retention_until',
        'supersedes_id'
      ].join(','))
      .order('verified_at', { ascending: false })
      .limit(1000);
    if (normalizedSearch) {
      query = query.ilike('applicant_name', `%${normalizedSearch}%`);
    }
    const { data, error } = await withSaveTimeout(
      signal => abortableRequest(query, signal),
      'Verification records load',
      USER_MANAGEMENT_TIMEOUT_MS
    );
    throwIfError(error);
    if (!Array.isArray(data) || data.some(record =>
      !record
      || typeof record.id !== 'string'
      || typeof record.applicant_name !== 'string'
      || typeof record.id_type !== 'string'
      || (record.id_number_masked !== null
        && (typeof record.id_number_masked !== 'string'
          || !/^\*{4}[A-Za-z0-9]{1,4}$/.test(record.id_number_masked)))
      || !record.ocr_summary
      || typeof record.ocr_summary !== 'object'
      || Object.prototype.hasOwnProperty.call(record.ocr_summary, 'id_number')
      || (record.face_scan_passed !== null && typeof record.face_scan_passed !== 'boolean')
      || !['match', 'manual_review', 'no_match', 'unable'].includes(record.face_match_result)
      || !['Approved', 'Rejected', 'Cancelled'].includes(record.final_status)
      || typeof record.verified_by !== 'string'
      || typeof record.verified_at !== 'string'
      || (record.role_assigned !== null && typeof record.role_assigned !== 'string')
    )) {
      throw new Error('The database returned invalid verification records.');
    }
    return data;
  },
  async updateUserRole(userId, role, reason = '') {
    if (typeof userId !== 'string' || !userId.trim()) {
      throw new TypeError('A user account is required.');
    }
    if (typeof reason !== 'string' || reason.length > 500) {
      throw new TypeError('The role-change reason must be 500 characters or fewer.');
    }
    if (!reason.trim()) {
      throw new TypeError('A reason is required to change a user role.');
    }
    const result = await requestBackendApi(
      `/api/admin/users/${encodeURIComponent(userId)}/role`,
      { method: 'PATCH', body: { role, reason } }
    );
    if (typeof result?.changed !== 'boolean') {
      throw new Error('The backend returned an invalid role update result.');
    }
    return result.changed;
  },
  async wasteServerTime() {
    const { data, error } = await withSaveTimeout(
      signal => abortableRequest(window.supabaseClient.rpc('costtrack_waste_server_time'), signal),
      'Server time request'
    );
    throwIfError(error);
    if (typeof data !== 'string' || Number.isNaN(new Date(data).getTime())) {
      throw new Error('The database returned an invalid server timestamp.');
    }
    return data;
  },
  async loadProductFormOptions() {
    const client = window.supabaseClient;
    const [categories, units, suppliers] = await Promise.all([
      loadActiveProductCategories(client),
      client.from('units').select('name,abbreviation').eq('is_active', true).order('name'),
      client.from('suppliers').select('name').eq('is_active', true).order('name')
    ]);
    throwIfError(units.error);
    throwIfError(suppliers.error);
    return {
      categories,
      units: units.data || [],
      suppliers: (suppliers.data || []).map(item => item.name)
    };
  },
  async loadProductCategories() {
    return loadActiveProductCategories();
  },
  async productLifecycle(action, productId, reason = '') {
    const { result: data } = await requestBackendApi(
      `/api/inventory/products/${encodeURIComponent(productId)}/lifecycle`,
      { method: 'POST', body: { action, reason: reason || '' } }
    );
    if (!data || typeof data !== 'object') {
      throw new Error('The database returned an invalid product lifecycle result.');
    }
    if (action === 'inspect') {
      const validUsage = data.usage && typeof data.usage === 'object' && !Array.isArray(data.usage);
      if ((data.action !== undefined && data.action !== action)
        || data.product_id !== productId
        || typeof data.is_active !== 'boolean'
        || typeof data.is_used !== 'boolean'
        || !validUsage
        || !Array.isArray(data.active_recipes)) {
        throw new Error('The database returned an invalid product lifecycle inspection result.');
      }
    } else if (data.action !== action) {
      throw new Error('The database returned an unexpected product lifecycle action.');
    }
    if (data.action === 'delete') recordVersions.delete(`ingredients:${productId}`);
    else if (data.updated_at) rememberVersion('ingredients', productId, data.updated_at);
    if (action !== 'inspect') {
      publishCollectionChange('ingredients', action === 'delete' ? 'deleted' : 'updated', productId);
    }
    return data;
  },
  async notificationReadKeys() {
    const result = await requestBackendApi('/api/notifications/read-state');
    if (!Array.isArray(result?.keys) || result.keys.some(key => typeof key !== 'string')) {
      throw new Error('The backend returned invalid notification read state.');
    }
    return result.keys;
  },
  async notificationResolvedKeys() {
    const result = await requestBackendApi('/api/notifications/resolved-state');
    if (!Array.isArray(result?.keys)) {
      throw new Error('The backend returned invalid resolved notification state.');
    }
    return result.keys;
  },
  async markNotificationsUnread(notificationKeys) {
    if (!Array.isArray(notificationKeys) || notificationKeys.some(key => typeof key !== 'string')) {
      throw new TypeError('Notification keys must be an array of strings.');
    }
    if (!notificationKeys.length) return 0;
    const result = await requestBackendApi('/api/notifications/unread', {
      method: 'POST',
      body: { notification_keys: notificationKeys }
    });
    if (!Number.isInteger(result?.updatedCount) || result.updatedCount < 0) {
      throw new Error('The backend returned an invalid unread update count.');
    }
    return result.updatedCount;
  },
  async resolveNotifications(notificationKeys) {
    if (!Array.isArray(notificationKeys) || notificationKeys.some(key => typeof key !== 'string')) {
      throw new TypeError('Notification keys must be an array of strings.');
    }
    if (!notificationKeys.length) return 0;
    const result = await requestBackendApi('/api/notifications/resolve', {
      method: 'POST',
      body: { notification_keys: notificationKeys }
    });
    if (!Number.isInteger(result?.updatedCount) || result.updatedCount < 0) {
      throw new Error('The backend returned an invalid resolution count.');
    }
    return result.updatedCount;
  },
  async markNotificationsRead(notificationKeys) {
    if (!Array.isArray(notificationKeys) || notificationKeys.some(key => typeof key !== 'string')) {
      throw new TypeError('Notification keys must be an array of strings.');
    }
    if (!notificationKeys.length) return 0;
    const result = await requestBackendApi('/api/notifications/read', {
      method: 'POST',
      body: { notification_keys: notificationKeys }
    });
    if (!Number.isInteger(result?.updatedCount) || result.updatedCount < 0) {
      throw new Error('The backend returned an invalid notification update count.');
    }
    return result.updatedCount;
  },
  async markTableAvailable(tableId) {
    if (typeof tableId !== 'string' || !tableId.trim()) {
      throw new TypeError('A table is required.');
    }
    const data = await requestBackendApi(`/api/tables/${encodeURIComponent(tableId)}/clean`, {
      method: 'POST',
      body: {}
    });
    if (data?.cleaned !== true) {
      throw new Error('The backend API returned an invalid table-cleaning result.');
    }
    publishRealtimeChange('pos-updated', 'changed', tableId);
    return true;
  },
  async load(collection) {
    const table = tableForCollection[collection];
    if (!table) throw new Error(`Unknown data collection: ${collection}`);
    const client = window.supabaseClient;
    let result;
    if (collection === 'users') {
      result = await withSaveTimeout(
        signal => abortableRequest(
          client.from('profiles')
            .select('id,email,full_name,role,account_status,updated_at')
            .in('account_status', ['Active', 'Deactivated'])
            .order('full_name'),
          signal
        ),
        'Staff list load',
        USER_MANAGEMENT_TIMEOUT_MS
      );
    } else if (collection === 'auditLogs') {
      const { data: authData, error: authError } = await client.auth.getUser();
      throwIfError(authError);
      const actorId = authData?.user?.id;
      if (!actorId) throw new Error('Your signed-in user could not be identified for the activity log.');
      result = await client.from(table)
        .select('id,actor_id,table_name,record_id,action,occurred_at')
        .eq('actor_id', actorId)
        .order('occurred_at', { ascending: false });
    } else if (collection === 'ingredients') {
      const { data, error } = await client.rpc('costtrack_load_products');
      throwIfError(error);
      return (data || []).map(row => mapDatabaseRecord(collection, row));
    } else if (collection === 'inventoryBatches') {
      const { batches } = await requestBackendApi('/api/inventory/batches');
      if (!Array.isArray(batches)) throw new Error('The inventory API returned an invalid batch list.');
      return batches.map(row => mapDatabaseRecord(collection, row));
    } else if (collection === 'recipes') {
      const { data, error } = await client.rpc('costtrack_load_recipes');
      throwIfError(error);
      return (data || []).map(row => mapDatabaseRecord(collection, row));
    } else {
      result = await client.from(table).select('*');
    }
    throwIfError(result.error);
    return (result.data || []).map(row => mapDatabaseRecord(collection, row));
  },
  async loadPricingHistory() {
    const tableNames = [
      'buffet_rates', 'pos_charge_items', 'pos_charge_item_variants',
      'pos_package_tiers', 'pos_package_inclusions', 'pos_discounts', 'pos_settings'
    ];
    const { data, error } = await window.supabaseClient
      .from('audit_logs')
      .select('id,actor_id,table_name,record_id,action,old_data,new_data,occurred_at')
      .in('table_name', tableNames)
      .order('occurred_at', { ascending: false })
      .limit(100);
    throwIfError(error);
    return (data || []).map(row => ({
      id: row.id,
      actorId: row.actor_id,
      tableName: row.table_name,
      recordId: row.record_id,
      action: row.action,
      oldData: row.old_data || null,
      newData: row.new_data || null,
      occurredAt: row.occurred_at
    }));
  },
  async loadRecord(collection, recordId) {
    const table = tableForCollection[collection];
    if (!table) throw new Error(`Unknown data collection: ${collection}`);
    const { data, error } = await window.supabaseClient
      .from(table)
      .select('*')
      .eq('id', recordId)
      .maybeSingle();
    throwIfError(error);
    return data ? mapDatabaseRecord(collection, data) : null;
  },
  async loadRelated(collection, relation, relatedId) {
    const table = tableForCollection[collection];
    const relationColumns = {
      billLines: { billId: 'bill_id' },
      billPayments: { billId: 'bill_id' },
      cashMovements: { shiftId: 'shift_id' },
      reservationDeposits: { reservationId: 'reservation_id' }
    };
    const column = relationColumns[collection]?.[relation];
    if (!table || !column) throw new Error(`Unsupported related-data query: ${collection}.${relation}`);
    const { data, error } = await window.supabaseClient
      .from(table)
      .select('*')
      .eq(column, relatedId);
    throwIfError(error);
    return (data || []).map(row => mapDatabaseRecord(collection, row));
  },
  mapRecord(collection, row) {
    return row ? mapDatabaseRecord(collection, row) : null;
  },
  async upsert(collection, record, expectedVersion) {
    if (collection === 'users') throw new Error('User accounts must be provisioned through Supabase Auth.');
    if (['inventoryTransactions', 'inventoryBatches', 'physicalCounts'].includes(collection)) {
      throw new Error('Inventory movements, batches, and counts must use the inventory API.');
    }
    if (collection === 'productionLogs') {
      throw new Error('Production history is recorded when a batch completes through the production API.');
    }
    const table = tableForCollection[collection];
    if (!table) throw new Error(`Unknown data collection: ${collection}`);
    const row = mapApplicationRecord(collection, record);
    if (collection === 'posSettings') {
      const { setting } = await requestBackendApi(
        `/api/admin/pos-settings/${encodeURIComponent(record.key)}`,
        {
          method: 'PATCH',
          body: { value: String(record.value ?? '') }
        }
      );
      if (!setting || typeof setting !== 'object'
        || setting.setting_key !== record.key
        || typeof setting.setting_value !== 'string') {
        throw new Error('The administrative API returned an invalid POS setting.');
      }
      const saved = mapDatabaseRecord(collection, setting);
      publishCollectionChange(collection, 'updated', record.id);
      return saved;
    }
    if (collection === 'wasteLogs') {
      const { waste } = await requestBackendApi('/api/waste/ingredients', {
        method: 'POST',
        body: {
          id: record.id,
          ingredientId: record.ingredientId,
          quantity: record.quantity,
          reason: record.reason,
          productionLogId: record.productionLogId || null,
          notes: record.notes || ''
        }
      });
      if (!waste || typeof waste !== 'object') {
        throw new Error('The backend API returned an invalid ingredient waste record.');
      }
      const saved = mapDatabaseRecord(collection, waste);
      publishCollectionChange(collection, 'waste-recorded', record.id);
      return saved;
    }
    if (collection === 'preparedFoodWasteLogs') {
      const { waste } = await requestBackendApi('/api/waste/prepared-food', {
        method: 'POST',
        body: {
          id: record.id,
          dishName: record.dishName,
          productionBatchId: record.productionBatchId || null,
          quantity: record.quantity,
          reason: record.reason,
          date: record.date,
          notes: record.notes || ''
        }
      });
      if (!waste || typeof waste !== 'object') {
        throw new Error('The backend API returned an invalid prepared-food waste record.');
      }
      const saved = mapDatabaseRecord(collection, waste);
      publishCollectionChange(collection, 'waste-recorded', record.id);
      return saved;
    }
    const dateColumn = {
      inventoryTransactions: 'transaction_date', productionLogs: 'production_date',
      wasteLogs: 'waste_date', preparedFoodWasteLogs: 'waste_date', physicalCounts: 'count_date',
      revenueRecords: 'business_date', reservations: 'reservation_date'
    }[collection];
    if (dateColumn && !row[dateColumn]) throw new Error('Enter a valid date before saving.');
    const versionKey = `${collection}:${record.id}`;
    const storedVersion = recordVersions.get(versionKey);
    const version = expectedVersion === undefined ? storedVersion : expectedVersion;
    let result;
    if (collection === 'ingredients') {
      if (version == null && storedVersion) throw new Error('This product changed in another session. Reload the page before saving your change.');
      const product = {
        name: record.name,
        category: record.category,
        unit: record.unit,
        minimum: record.minimum,
        preferredSupplier: record.preferredSupplier || '',
        trackExpiry: record.trackExpiry === true,
        shelfLifeDays: record.shelfLifeDays == null ? null : Number(record.shelfLifeDays),
        notes: record.notes || ''
      };
      const isUpdate = version != null;
      const result = await requestBackendApi(
        isUpdate ? `/api/inventory/products/${encodeURIComponent(record.id)}` : '/api/inventory/products',
        {
          method: isUpdate ? 'PATCH' : 'POST',
          body: isUpdate
            ? { ...product, expectedUpdatedAt: version }
            : { id: record.id, ...product }
        }
      );
      if (!result?.product || typeof result.product !== 'object') {
        throw new Error('The inventory API returned an invalid product.');
      }
      if (result.product.updated_at) rememberVersion(collection, record.id, result.product.updated_at);
      const saved = mapDatabaseRecord(collection, result.product);
      publishCollectionChange(collection, isUpdate ? 'updated' : 'created', record.id);
      return saved;
    }
    if (collection === 'recipes') {
      if (version == null && storedVersion) throw new Error('This recipe changed in another session. Reload the page before saving your change.');
      const { data, error } = await withSaveTimeout(
        signal => abortableRequest(window.supabaseClient.rpc('save_recipe', {
          payload: {
            ...row,
            ingredients: row.ingredients.map(line => ({
              ingredient_id: line.ingredientId,
              quantity: line.quantity
            }))
          },
          expected_updated_at: version || null
        }), signal),
        'Recipe save'
      );
      throwIfError(error);
      if (data?.updated_at) rememberVersion(collection, record.id, data.updated_at);
      const saved = data ? mapDatabaseRecord(collection, data) : record;
      publishCollectionChange(collection, 'updated', record.id);
      return saved;
    }
    if (collection === 'reservations') {
      const reservation = { ...row };
      delete reservation.created_at;
      const isUpdate = version != null;
      const saved = await requestBackendApi(
        isUpdate
          ? `/api/staff/reservations/${encodeURIComponent(record.id)}`
          : '/api/staff/reservations',
        {
          method: isUpdate ? 'PATCH' : 'POST',
          body: isUpdate
            ? { ...reservation, expected_updated_at: version }
            : reservation
        }
      );
      if (!saved?.reservation || typeof saved.reservation !== 'object') {
        throw new Error('The reservation API returned an invalid reservation.');
      }
      if (saved.reservation.updated_at) rememberVersion(collection, record.id, saved.reservation.updated_at);
      publishCollectionChange(collection, isUpdate ? 'updated' : 'created', record.id);
      return mapDatabaseRecord(collection, saved.reservation);
    }
    if (collection === 'restaurantTables') {
      const tableRecord = {
        id: record.id,
        seats: Number(row.seats),
        table_type: row.table_type,
        area: row.area,
        x: Number(row.x),
        y: Number(row.y)
      };
      const isUpdate = version != null;
      const saved = await requestBackendApi(
        isUpdate
          ? `/api/tables/${encodeURIComponent(record.id)}`
          : '/api/tables',
        {
          method: isUpdate ? 'PATCH' : 'POST',
          body: isUpdate
            ? { ...tableRecord, expected_updated_at: version }
            : tableRecord
        }
      );
      if (!saved?.table || typeof saved.table !== 'object') {
        throw new Error('The table API returned an invalid table.');
      }
      if (saved.table.updated_at) rememberVersion(collection, record.id, saved.table.updated_at);
      publishCollectionChange(collection, isUpdate ? 'updated' : 'created', record.id);
      return mapDatabaseRecord(collection, saved.table);
    }
    if (version) {
      result = await withSaveTimeout(signal => abortableRequest(
        window.supabaseClient.from(table).update(row).eq('id', record.id).eq('updated_at', version).select('updated_at').maybeSingle(),
        signal
      ), 'Record save');
      throwIfError(result.error);
      if (!result.data) throw new Error('This record changed in another session. Reload the page before saving your change.');
    } else {
      if (storedVersion) throw new Error('This record changed in another session. Reload the page before saving your change.');
      result = await withSaveTimeout(signal => abortableRequest(
        window.supabaseClient.from(table).insert(row).select('updated_at').single(),
        signal
      ), 'Record save');
      throwIfError(result.error);
    }
    rememberVersion(collection, record.id, result.data.updated_at);
    publishCollectionChange(collection, 'updated', record.id);
    return { ...record, updatedAt: result.data.updated_at };
  },
  async remove(collection, recordId, expectedVersion) {
    if (collection === 'users') throw new Error('User accounts must be managed through Supabase Auth.');
    if (['inventoryTransactions', 'inventoryBatches', 'physicalCounts'].includes(collection)) {
      throw new Error('Inventory movements, batches, and counts cannot be deleted from the browser.');
    }
    if (['productionLogs', 'wasteLogs', 'preparedFoodWasteLogs'].includes(collection)) {
      throw new Error('Production and waste history records are append-only.');
    }
    const table = tableForCollection[collection];
    if (!table) throw new Error(`Unknown data collection: ${collection}`);
    const storedVersion = recordVersions.get(`${collection}:${recordId}`);
    const version = expectedVersion === undefined ? storedVersion : expectedVersion;
    if (version == null && storedVersion) throw new Error('This record changed in another session. Reload the page before deleting it.');
    if (collection === 'reservations' || collection === 'restaurantTables') {
      if (!version) throw new Error('Reload this record before deleting it.');
      const path = collection === 'reservations'
        ? `/api/staff/reservations/${encodeURIComponent(recordId)}`
        : `/api/tables/${encodeURIComponent(recordId)}`;
      await requestBackendApi(path, {
        method: 'DELETE',
        body: { expected_updated_at: version }
      });
      recordVersions.delete(`${collection}:${recordId}`);
      publishCollectionChange(collection, 'deleted', recordId);
      return;
    }
    let request = window.supabaseClient.from(table).delete().eq('id', recordId);
    if (version) request = request.eq('updated_at', version);
    const { data, error } = await request.select('id');
    throwIfError(error);
    if (!data?.length) throw new Error('This record changed or is no longer available. Reload the page and try again.');
    recordVersions.delete(`${collection}:${recordId}`);
    publishCollectionChange(collection, 'deleted', recordId);
  },
  async submitPublicReservation(payload) {
    const apiBaseUrl = String(window.ROMS_API_BASE_URL || '').replace(/\/+$/, '');
    if (!apiBaseUrl) throw new Error('The ROMS reservation API is not configured.');

    let response;
    try {
      response = await fetch(`${apiBaseUrl}/api/reservations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    } catch {
      throw new Error('Could not reach the reservation API. Start the ROMS backend and try again.');
    }

    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error('The reservation API returned an invalid response.');
    }
    if (!response.ok) {
      throw new Error(typeof result?.error === 'string'
        ? result.error
        : 'The reservation could not be submitted.');
    }
    if (typeof result?.reference !== 'string' || !result.reference.trim()) {
      throw new Error('The reservation API did not return a reservation reference.');
    }
    return { reference: result.reference };
  },
  async listPublicReservationPackages() {
    const { data, error } = await window.supabaseClient.rpc('public_list_reservation_packages');
    throwIfError(error);
    if (!Array.isArray(data)) throw new Error('The public reservation package service returned an invalid response.');
    return data.map(item => {
      if (item?.unit_price == null) {
        throw new Error('The public reservation package service returned an invalid package.');
      }
      const unitPrice = Number(item?.unit_price);
      if (typeof item?.id !== 'string' || !item.id.trim()
        || typeof item?.name !== 'string' || !item.name.trim()
        || !Number.isFinite(unitPrice) || unitPrice < 0) {
        throw new Error('The public reservation package service returned an invalid package.');
      }
      return { id: item.id.trim(), name: item.name.trim(), unitPrice };
    });
  },
  async sendPublicReservationReference(reference, email) {
    const { data, error } = await window.supabaseClient.functions.invoke(
      'send-reservation-email',
      { body: { reference, email } }
    );
    throwIfError(error);
    if (!data || data.sent !== true) {
      throw new Error('The reservation email service returned an invalid response.');
    }
    return true;
  },
  async getPublicReservationStatus(reference, contact) {
    const { data, error } = await window.supabaseClient.rpc('public_get_reservation_status', {
      reference,
      contact
    });
    throwIfError(error);
    return data;
  },
  async reportAnalytics(reportKey, startDate, endDate, groupBy, includeWaste) {
    const { data, error } = await window.supabaseClient.rpc('report_analytics', {
      report_key: reportKey,
      start_date: startDate,
      end_date: endDate,
      group_by: groupBy || 'day',
      include_waste: includeWaste !== false
    });
    throwIfError(error);
    return data || {};
  },
  async posRevenueReport(reportKey, startDate, endDate, groupBy, includeWaste, page, pageSize) {
    const controller = new AbortController();
    let timedOut = false;
    let timeoutId;
    try {
      const request = window.supabaseClient.rpc('pos_revenue_report', {
        p_report_key: reportKey,
        p_start_date: startDate || null,
        p_end_date: endDate || null,
        p_group_by: groupBy || 'day',
        p_include_waste: includeWaste !== false,
        p_page: page || 1,
        p_page_size: pageSize || 100
      }).abortSignal(controller.signal);
      const timeout = new Promise((resolve, reject) => {
        timeoutId = window.setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error('POS revenue report timed out after 15 seconds.'));
        }, POS_BILL_SAVE_TIMEOUT_MS);
      });
      const { data, error } = await Promise.race([request, timeout]);
      throwIfError(error);
      return data || {};
    } catch (error) {
      if (timedOut) {
        throw new Error('POS revenue report timed out after 15 seconds. Retry loading the report.');
      }
      throw error;
    } finally {
      window.clearTimeout(timeoutId);
    }
  },
  async receiveDelivery(payload) {
    const { receipt } = await requestBackendApi('/api/inventory/receiving', {
      method: 'POST',
      body: {
        supplierName: payload.supplierName,
        invoiceNumber: payload.invoiceNumber || '',
        invoiceDate: payload.invoiceDate,
        receivedDate: payload.receivedDate,
        note: payload.note || '',
        lines: payload.lines.map(line => ({
          id: line.id,
          ingredientId: line.ingredientId,
          quantity: line.quantity,
          unitCost: line.unitCost,
          batchCode: line.batchCode || '',
          expirationDate: line.expirationDate || null
        }))
      }
    });
    if (!receipt || typeof receipt !== 'object') {
      throw new Error('The inventory API returned an invalid receipt.');
    }
    publishRealtimeChange('inventory-updated', 'received');
    return receipt;
  },
  async recordInventoryAdjustment(payload) {
    const { adjustment } = await requestBackendApi('/api/inventory/adjustments', {
      method: 'POST',
      body: {
        id: payload.id,
        ingredientId: payload.ingredientId,
        actual: payload.actual,
        ...(payload.date ? { countDate: payload.date } : {})
      }
    });
    if (!adjustment || typeof adjustment !== 'object') {
      throw new Error('The inventory API returned an invalid stock adjustment.');
    }
    publishRealtimeChange('inventory-updated', 'count-adjusted', payload.ingredientId);
    return mapDatabaseRecord('physicalCounts', adjustment);
  },
  async getExpectedCovers(serviceDate, mealPeriod) {
    const { data, error } = await window.supabaseClient.rpc('get_expected_covers', {
      service_date: serviceDate,
      meal_period: mealPeriod || null
    });
    throwIfError(error);
    return Array.isArray(data) ? data[0] || {} : data || {};
  },
  async loadProductionBatches(serviceDate) {
    const { data, error } = await window.supabaseClient.rpc('costtrack_load_production_batches', {
      service_date_value: dateValue(serviceDate)
    });
    throwIfError(error);
    return (data || []).map(row => ({
      id: row.id,
      recipeId: row.recipe_id,
      serviceDate: row.service_date,
      batchNumber: Number(row.batch_number),
      batchCount: Number(row.batch_count),
      batchYield: Number(row.batch_yield),
      expectedCovers: Number(row.expected_covers),
      prepTarget: Number(row.prep_target),
      status: row.status,
      startedAt: row.started_at,
      startedBy: row.started_by,
      readyAt: row.ready_at,
      readyBy: row.ready_by,
      productionLogId: row.production_log_id,
      recipeName: row.recipe_name,
      category: row.category
    }));
  },
  async startProductionBatches(recipeId, serviceDate, batchIds) {
    const { batches } = await requestBackendApi('/api/production/batches', {
      method: 'POST',
      body: {
        recipeId,
        serviceDate: dateValue(serviceDate),
        batches: batchIds
      }
    });
    if (!Array.isArray(batches)) {
      throw new Error('The backend API returned an invalid production batch list.');
    }
    if (batches.length) {
      publishRealtimeChange('inventory-updated', 'production-consumed');
    }
    return batches;
  },
  async loadProductionHistory(startDate, endDate) {
    const { data, error } = await window.supabaseClient.rpc('costtrack_load_production_history', {
      start_date_value: dateValue(startDate),
      end_date_value: dateValue(endDate)
    });
    throwIfError(error);
    return (data || []).map(row => ({
      id: row.id,
      recipeId: row.recipe_id,
      serviceDate: row.service_date,
      batchNumber: Number(row.batch_number),
      portions: Number(row.portions),
      status: row.status,
      startedAt: row.started_at,
      readyAt: row.ready_at,
      productionLogId: row.production_log_id,
      recipeName: row.recipe_name,
      category: row.category,
      legacyTimeUnknown: Boolean(row.legacy_time_unknown)
    }));
  },
  async completeProductionBatch(batchId) {
    const { batch } = await requestBackendApi(
      `/api/production/batches/${encodeURIComponent(batchId)}/complete`,
      { method: 'POST', body: {} }
    );
    if (!batch || typeof batch !== 'object') {
      throw new Error('The backend API returned an invalid completed production batch.');
    }
    publishRealtimeChange('inventory-updated', 'production-completed', batchId);
    return batch;
  },
  async posSaveBill(payload) {
    let data;
    try {
      data = await requestBackendApi('/api/pos/bills', {
        method: 'POST',
        body: {
          billId: payload.billId || null,
          customerName: payload.customerName,
          notes: payload.notes || '',
          reservationId: payload.reservationId || null,
          adultCount: payload.adultCount,
          seniorCount: payload.seniorCount,
          kidsCount: payload.kidsCount,
          compedCount: payload.compedCount,
          discountId: payload.discountId || null,
          discountReason: payload.discountReason || '',
          extraLines: payload.extraLines || [],
          idempotencyKey: payload.idempotencyKey || null,
          tableId: payload.tableId || null,
          chargeExtraPax: Boolean(payload.chargeExtraPax)
        }
      });
    } catch (error) {
      if (/timed out/i.test(error?.message || '')) {
        throw new Error('Bill save timed out after 15 seconds. The server may still finish the request. Retry from this same form to reuse its idempotency key, or reload the bill list before starting another bill.');
      }
      throw error;
    }
    if (!data || typeof data !== 'object') {
      throw new Error('The backend API returned an invalid bill-save response.');
    }
    publishRealtimeChange('pos-updated', 'bill-saved', data?.bill?.id || payload.billId || undefined);
    return data;
  },
  async posSeatAndOpenWalkIn(payload) {
    let data;
    try {
      data = await requestBackendApi('/api/pos/walk-ins', {
        method: 'POST',
        body: {
          customerName: payload.customerName || 'Walk-in guest',
          phone: payload.phone || '',
          email: payload.email || '',
          date: dateValue(payload.date),
          time: timeValue(payload.time),
          tableId: payload.tableId,
          adultCount: payload.adultCount,
          seniorCount: payload.seniorCount,
          kidsCount: payload.kidsCount,
          notes: payload.notes || '',
          idempotencyKey: payload.idempotencyKey
        }
      });
    } catch (error) {
      if (/timed out/i.test(error?.message || '')) {
        throw new Error('Walk-in seat-and-bill request timed out after 15 seconds. The server may still finish it. Retry from this same form to reuse its idempotency key, or reload the Walk-in and bill lists before starting another request.');
      }
      throw error;
    }
    if (!data || typeof data !== 'object') {
      throw new Error('The backend API returned an invalid Walk-in response.');
    }
    publishRealtimeChange('pos-updated', 'created', data?.bill?.id);
    return data;
  },
  async posCloseBill(billId, tenderedAmount, idempotencyKey) {
    let data;
    try {
      data = await requestBackendApi(`/api/pos/bills/${encodeURIComponent(billId)}/close`, {
        method: 'POST',
        body: { tenderedAmount, idempotencyKey }
      });
    } catch (error) {
      if (/timed out/i.test(error?.message || '')) {
        throw new Error('Bill close timed out after 15 seconds. The server may still finish it. Retry from this same payment form to reuse its idempotency key, or reload Cashier and check the bill status before retrying.');
      }
      throw error;
    }
    if (!data || typeof data !== 'object') {
      throw new Error('The backend API returned an invalid bill-close response.');
    }
    publishRealtimeChange('pos-updated', 'bill-closed', billId);
    return data;
  },
  async posRequestBillVoid(billId, reason) {
    const data = await requestBackendApi(
      `/api/pos/bills/${encodeURIComponent(billId)}/void-requests`,
      { method: 'POST', body: { reason } }
    );
    if (!data || typeof data !== 'object') {
      throw new Error('The backend API returned an invalid void-request response.');
    }
    publishRealtimeChange('pos-updated', 'approval-updated', billId);
    return data;
  },
  async posDecideBillApproval(approvalId, decision, reason) {
    const data = await requestBackendApi(
      `/api/pos/approvals/${encodeURIComponent(approvalId)}/decision`,
      { method: 'POST', body: { decision, reason: reason || '' } }
    );
    if (!data || typeof data !== 'object') {
      throw new Error('The backend API returned an invalid approval response.');
    }
    publishRealtimeChange('pos-updated', 'approval-updated', approvalId);
    return data;
  },
  async posOpenShift(openingCash, notes) {
    const data = await requestBackendApi('/api/pos/shifts', {
      method: 'POST',
      body: { openingCash, notes: notes || '' }
    });
    if (!data || typeof data !== 'object') {
      throw new Error('The backend API returned an invalid opened-shift response.');
    }
    publishRealtimeChange('pos-updated', 'shift-opened', data?.shift?.id);
    return data;
  },
  async posShiftSummary(shiftId) {
    const { data, error } = await window.supabaseClient.rpc('pos_shift_summary', {
      p_shift_id: shiftId
    });
    throwIfError(error);
    return data;
  },
  async posCloseShift(shiftId, countedCash, notes) {
    const data = await requestBackendApi(
      `/api/pos/shifts/${encodeURIComponent(shiftId)}/close`,
      { method: 'POST', body: { countedCash, notes: notes || '' } }
    );
    if (!data || typeof data !== 'object') {
      throw new Error('The backend API returned an invalid shift-close response.');
    }
    if (data?.blocked) {
      publishRealtimeChange('pos-updated', 'changed', shiftId);
    } else {
      publishRealtimeChange('pos-updated', 'shift-closed', shiftId);
    }
    return data;
  },
  async posRecordCashMovement(shiftId, movementType, amount, reason, idempotencyKey) {
    const data = await requestBackendApi(
      `/api/pos/shifts/${encodeURIComponent(shiftId)}/cash-movements`,
      {
        method: 'POST',
        body: { movementType, amount, reason, idempotencyKey }
      }
    );
    if (!data || typeof data !== 'object') {
      throw new Error('The backend API returned an invalid cash-movement response.');
    }
    publishRealtimeChange('pos-updated', 'cash-recorded', shiftId);
    return data;
  },
  async posListUnresolvedStaleBookings() {
    const controller = new AbortController();
    let timedOut = false;
    let timeoutId;
    try {
      const request = window.supabaseClient
        .rpc('pos_list_unresolved_stale_bookings')
        .abortSignal(controller.signal);
      const timeout = new Promise((resolve, reject) => {
        timeoutId = window.setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error('Unresolved bookings request timed out after 15 seconds.'));
        }, POS_BILL_SAVE_TIMEOUT_MS);
      });
      const { data, error } = await Promise.race([request, timeout]);
      throwIfError(error);
      const rows = data || [];
      if (!Array.isArray(rows)) {
        throw new Error('Unresolved bookings response is not a list.');
      }
      return rows.map((row, index) => {
        const reservationId = [row?.reservation_id, row?.reservationId, row?.id]
          .map(value => String(value ?? '').trim())
          .find(Boolean);
        if (!reservationId) {
          throw new Error(`Unresolved booking row ${index + 1} is missing a reservation ID.`);
        }
        return { ...row, reservation_id: reservationId };
      });
    } catch (error) {
      if (timedOut) {
        throw new Error('Unresolved bookings request timed out after 15 seconds. Retry loading the list.');
      }
      throw error;
    } finally {
      window.clearTimeout(timeoutId);
    }
  },
  async posResolveStaleBooking(payload) {
    const reservationId = String(payload?.reservationId || '').trim();
    if (!reservationId) throw new Error('A reservation ID is required.');
    try {
      const { result } = await requestBackendApi(
        `/api/staff/reservations/${encodeURIComponent(reservationId)}/resolve-stale-booking`,
        {
          method: 'POST',
          body: {
            outcome: payload.outcome,
            reason: payload.reason,
            confirm_no_meal: payload.confirmNoMeal,
            deposit_action: payload.depositAction || null,
            deposit_reason: payload.depositReason || '',
            idempotency_key: payload.idempotencyKey
          }
        }
      );
      if (!result || typeof result !== 'object') {
        throw new Error('The backend API returned an invalid stale booking resolution.');
      }
      publishRealtimeChange('pos-updated', 'booking-resolved', reservationId);
      return result;
    } catch (error) {
      if (/timed out/i.test(error?.message || '')) {
        throw new Error('Stale booking resolution timed out after 15 seconds. The server may still finish it. Retry from this same dialog to reuse its idempotency key, or reload the Unresolved list before starting another resolution.');
      }
      throw error;
    }
  },
  async posRecordReservationDeposit(reservationId, amount, notes, idempotencyKey) {
    const { data, error } = await withSaveTimeout(
      signal => abortableRequest(window.supabaseClient.rpc('pos_record_reservation_deposit', {
        p_reservation_id: reservationId, p_amount: amount, p_notes: notes || '',
        p_idempotency_key: idempotencyKey
      }), signal),
      'Deposit save'
    );
    throwIfError(error);
    publishRealtimeChange('pos-updated', 'deposit-recorded', reservationId);
    return data;
  },
  async posReservationDepositDecision(depositId, decision, reason) {
    const { data, error } = await withSaveTimeout(
      signal => abortableRequest(window.supabaseClient.rpc('pos_reservation_deposit_decision', {
        p_deposit_id: depositId, p_decision: decision, p_reason: reason
      }), signal),
      'Deposit action'
    );
    throwIfError(error);
    publishRealtimeChange('pos-updated', 'deposit-updated', depositId);
    return data;
  },
  async posReservationDepositHistory(reservationId) {
    const { data, error } = await window.supabaseClient.rpc('pos_reservation_deposit_history', {
      p_reservation_id: reservationId
    });
    throwIfError(error);
    return data || { deposits: [], actions: [] };
  },
  async posBillClosePreview(billId) {
    const { data, error } = await window.supabaseClient.rpc('pos_bill_close_preview', {
      p_bill_id: billId
    });
    throwIfError(error);
    return data;
  },
  async posRefreshNotifications() {
    const result = await requestBackendApi('/api/notifications/pos-refresh', {
      method: 'POST',
      body: {}
    });
    if (!Number.isInteger(result?.createdCount) || result.createdCount < 0) {
      throw new Error('The backend returned an invalid POS notification refresh count.');
    }
    return result.createdCount;
  },
  version(collection, recordId) {
    return recordVersions.get(`${collection}:${recordId}`) || null;
  },
  clearVersions() {
    recordVersions.clear();
  }
};
