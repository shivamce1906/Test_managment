import { Types } from 'mongoose';
import {
  Expense,
  RecurringExpense,
  PettyCashEntry,
  DayClosure,
  Bill,
  DueReceipt,
  Branch,
  Advance,
} from '../models';
import { AppError, ErrorCode, getBusinessDate, addDays, logger } from '../utils';
import { RequestContext, toObjectId } from './context';
import { logAction } from './audit.service';
import { dayEndReportQueue } from '../workers/queues';
import { generateDayEndPdf, uploadPdf } from '../integrations';
import { z } from 'zod';
import {
  createExpenseSchema,
  updateExpenseSchema,
  createRecurringExpenseSchema,
  logRecurringExpenseSchema,
  createPettyCashSchema,
  submitDayClosureSchema,
  reopenDayClosureSchema,
} from '../validations';
import { hasPermission } from '../middlewares/permission.middleware';

/** Managers and branch logins only touch their own branches' expenses. */
function assertBranchScope(ctx: RequestContext, branchId: Types.ObjectId): void {
  if ((ctx.role === 'manager' || ctx.role === 'branch') && !ctx.branchIds.includes(branchId.toString())) {
    throw new AppError(404, ErrorCode.RESOURCE_NOT_FOUND, 'Expense not found');
  }
}

/** Indian notes and coins in rupees, as used in the denominations count. */
const DENOMINATIONS = ['2000', '500', '200', '100', '50', '20', '10', '5', '2', '1'];

/** Computes current petty cash box balance for a branch across all PettyCashEntry records. */
export async function getPettyCashBalance(
  businessId: Types.ObjectId | string,
  branchId: Types.ObjectId | string
): Promise<number> {
  const bId = toObjectId(businessId);
  const brId = toObjectId(branchId);
  const [entries, branch] = await Promise.all([
    PettyCashEntry.find({ businessId: bId, branchId: brId }).lean(),
    Branch.findOne({ _id: brId, businessId: bId }).select('pettyCashFloatPaise').lean(),
  ]);

  let hasFloat = false;
  let balance = 0;
  for (const e of entries) {
    if (e.type === 'float') {
      hasFloat = true;
      balance += e.amountPaise;
    } else if (e.type === 'topup') {
      balance += e.amountPaise;
    } else if (e.type === 'expense' || e.type === 'deposit') {
      balance -= e.amountPaise;
    }
  }
  if (!hasFloat) {
    balance += branch?.pettyCashFloatPaise || 0;
  }
  return balance;
}

// ----------------------------------------------------
// Expenses
// ----------------------------------------------------

export async function createExpense(
  ctx: RequestContext,
  branchId: string | Types.ObjectId,
  input: z.infer<typeof createExpenseSchema>
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  const businessDate = input.businessDate || getBusinessDate();
  if (businessDate > getBusinessDate()) {
    throw new AppError(422, ErrorCode.VALIDATION_ERROR, 'An expense cannot be dated in the future', { fields: { businessDate: 'Future date' } });
  }
  if (input.paidFrom === 'till' && input.mode !== 'cash') {
    throw new AppError(422, ErrorCode.VALIDATION_ERROR, 'Money paid from the till is cash', { fields: { mode: 'Use cash for till payments' } });
  }
  if (input.paidFrom === 'petty_cash' && input.mode !== 'cash') {
    throw new AppError(422, ErrorCode.VALIDATION_ERROR, 'Money paid from petty cash is cash', { fields: { mode: 'Use cash for petty cash payments' } });
  }

  const businessId = toObjectId(ctx.businessId);
  const brId = toObjectId(branchId);

  // Check if day is already closed & approved
  const closure = await DayClosure.findOne({
    businessId,
    branchId: brId,
    businessDate,
    status: 'approved',
  });
  if (closure) {
    throw new AppError(409, ErrorCode.DAY_CLOSED, 'Cannot add expense to an approved closed day');
  }

  // P2-15: Detect duplicate category expense in the same month
  const monthPrefix = businessDate.slice(0, 7);
  const existingSameMonth = await Expense.findOne({
    businessId,
    branchId: brId,
    category: input.category,
    businessDate: { $regex: `^${monthPrefix}` },
    deletedAt: null,
  }).lean();

  const expense = await Expense.create({
    businessId,
    branchId: brId,
    businessDate,
    category: input.category,
    amountPaise: input.amountPaise,
    mode: input.mode,
    paidFrom: input.paidFrom,
    note: input.note,
    receiptKey: input.receiptKey,
    recurringId: input.recurringId ? toObjectId(input.recurringId) : undefined,
    createdBy: toObjectId(ctx.userId),
    updatedBy: toObjectId(ctx.userId),
  });

  // P0-7: Post petty-cash expenses to the petty-cash ledger
  const warnings: string[] = [];
  let pettyCashBalancePaise: number | undefined;
  if (input.paidFrom === 'petty_cash') {
    await PettyCashEntry.create({
      businessId,
      branchId: brId,
      businessDate,
      type: 'expense',
      amountPaise: input.amountPaise,
      refId: expense._id,
      createdBy: toObjectId(ctx.userId),
      updatedBy: toObjectId(ctx.userId),
    });
    pettyCashBalancePaise = await getPettyCashBalance(businessId, brId);
    if (pettyCashBalancePaise < 0) {
      warnings.push(`Petty cash balance is negative (Rs. ${Math.abs(pettyCashBalancePaise / 100).toFixed(2)})`);
    }
  }

  if (existingSameMonth && !input.confirmDuplicate) {
    warnings.push(`An expense for ${input.category} was already logged this month (${existingSameMonth.businessDate})`);
  }

  await logAction({
    businessId,
    branchId: brId,
    actorId: toObjectId(ctx.userId),
    actorRole: ctx.role,
    action: 'expense.created',
    targetType: 'expense',
    targetId: expense._id,
    after: expense.toObject(),
  });

  const out: any = expense.toObject();
  if (pettyCashBalancePaise !== undefined) out.pettyCashBalancePaise = pettyCashBalancePaise;
  if (warnings.length) {
    out.warning = warnings.join('; ');
    out.warnings = warnings;
  }
  return out;
}

export async function updateExpense(
  ctx: RequestContext,
  expenseId: string | Types.ObjectId,
  input: z.infer<typeof updateExpenseSchema>
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  const businessId = toObjectId(ctx.businessId);
  const expense = await Expense.findOne({ _id: toObjectId(expenseId), businessId, deletedAt: null });
  if (!expense) {
    throw new AppError(404, ErrorCode.RESOURCE_NOT_FOUND, 'Expense not found');
  }
  assertBranchScope(ctx, expense.branchId);

  const closure = await DayClosure.findOne({
    businessId,
    branchId: expense.branchId,
    businessDate: expense.businessDate,
    status: 'approved',
  });
  if (closure) {
    throw new AppError(409, ErrorCode.DAY_CLOSED, 'Cannot modify expense on an approved closed day');
  }
  const mode = input.mode || expense.mode;
  const paidFrom = input.paidFrom || expense.paidFrom;
  if (paidFrom === 'till' && mode !== 'cash') {
    throw new AppError(422, ErrorCode.VALIDATION_ERROR, 'Money paid from the till is cash', { fields: { mode: 'Use cash for till payments' } });
  }
  if (paidFrom === 'petty_cash' && mode !== 'cash') {
    throw new AppError(422, ErrorCode.VALIDATION_ERROR, 'Money paid from petty cash is cash', { fields: { mode: 'Use cash for petty cash payments' } });
  }

  const before = expense.toObject();

  if (input.category) expense.category = input.category;
  if (input.amountPaise !== undefined) expense.amountPaise = input.amountPaise;
  if (input.mode) expense.mode = input.mode;
  if (input.paidFrom) expense.paidFrom = input.paidFrom;
  if (input.note !== undefined) expense.note = input.note;
  if (input.receiptKey !== undefined) expense.receiptKey = input.receiptKey;

  (expense as any).updatedBy = toObjectId(ctx.userId);
  await expense.save();

  // Sync PettyCashEntry for paidFrom === 'petty_cash'
  let warning: string | undefined;
  let pettyCashBalancePaise: number | undefined;
  if (expense.paidFrom === 'petty_cash') {
    await PettyCashEntry.findOneAndUpdate(
      { businessId, branchId: expense.branchId, refId: expense._id, type: 'expense' },
      {
        $set: {
          businessDate: expense.businessDate,
          amountPaise: expense.amountPaise,
          updatedBy: toObjectId(ctx.userId),
        },
        $setOnInsert: {
          businessId,
          branchId: expense.branchId,
          type: 'expense',
          refId: expense._id,
          createdBy: toObjectId(ctx.userId),
        },
      },
      { upsert: true }
    );
    pettyCashBalancePaise = await getPettyCashBalance(businessId, expense.branchId);
    if (pettyCashBalancePaise < 0) {
      warning = `Petty cash balance is negative (Rs. ${Math.abs(pettyCashBalancePaise / 100).toFixed(2)})`;
    }
  } else {
    await PettyCashEntry.deleteMany({ businessId, branchId: expense.branchId, refId: expense._id, type: 'expense' });
  }

  await logAction({
    businessId,
    branchId: expense.branchId,
    actorId: toObjectId(ctx.userId),
    actorRole: ctx.role,
    action: 'expense.updated',
    targetType: 'expense',
    targetId: expense._id,
    before,
    after: expense.toObject(),
  });

  const out: any = expense.toObject();
  if (pettyCashBalancePaise !== undefined) out.pettyCashBalancePaise = pettyCashBalancePaise;
  if (warning) out.warning = warning;
  return out;
}

export async function deleteExpense(
  ctx: RequestContext,
  expenseId: string | Types.ObjectId
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  const businessId = toObjectId(ctx.businessId);
  const expense = await Expense.findOne({ _id: toObjectId(expenseId), businessId, deletedAt: null });
  if (!expense) {
    throw new AppError(404, ErrorCode.RESOURCE_NOT_FOUND, 'Expense not found');
  }
  assertBranchScope(ctx, expense.branchId);

  const closure = await DayClosure.findOne({
    businessId,
    branchId: expense.branchId,
    businessDate: expense.businessDate,
    status: 'approved',
  });
  if (closure) {
    throw new AppError(409, ErrorCode.DAY_CLOSED, 'Cannot delete expense on an approved closed day');
  }

  const before = expense.toObject();
  expense.deletedAt = new Date();
  (expense as any).updatedBy = toObjectId(ctx.userId);
  await expense.save();

  await PettyCashEntry.deleteMany({ businessId, branchId: expense.branchId, refId: expense._id, type: 'expense' });

  await logAction({
    businessId,
    branchId: expense.branchId,
    actorId: toObjectId(ctx.userId),
    actorRole: ctx.role,
    action: 'expense.deleted',
    targetType: 'expense',
    targetId: expense._id,
    before,
  });

  return { success: true };
}

export async function getExpenses(
  ctx: RequestContext,
  branchId: string | Types.ObjectId,
  filter?: { date?: string; from?: string; to?: string; fromDate?: string; toDate?: string; category?: string }
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  const query: any = { businessId: toObjectId(ctx.businessId), branchId: toObjectId(branchId), deletedAt: null };
  const from = filter?.from || filter?.fromDate;
  const to = filter?.to || filter?.toDate;
  if (filter?.date) {
    query.businessDate = filter.date;
  } else if (from || to) {
    query.businessDate = {};
    if (from) query.businessDate.$gte = from;
    if (to) query.businessDate.$lte = to;
  }
  if (filter?.category) query.category = filter.category;

  return Expense.find(query).sort({ businessDate: -1, createdAt: -1 });
}

// ----------------------------------------------------
// Recurring Expenses
// ----------------------------------------------------

export async function createRecurringExpense(
  ctx: RequestContext,
  branchId: string | Types.ObjectId,
  input: z.infer<typeof createRecurringExpenseSchema>
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  const rec = await RecurringExpense.create({
    businessId: toObjectId(ctx.businessId),
    branchId: toObjectId(branchId),
    category: input.category,
    amountPaise: input.amountPaise,
    dayOfMonth: input.dayOfMonth,
    active: input.active,
    createdBy: toObjectId(ctx.userId),
    updatedBy: toObjectId(ctx.userId),
  });

  await logAction({
    businessId: toObjectId(ctx.businessId),
    branchId: toObjectId(branchId),
    actorId: toObjectId(ctx.userId),
    actorRole: ctx.role,
    action: 'recurring_expense.created',
    targetType: 'recurringExpense',
    targetId: rec._id,
    after: rec.toObject(),
  });

  return rec;
}

export async function getRecurringExpenses(
  ctx: RequestContext,
  branchId: string | Types.ObjectId
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  const businessId = toObjectId(ctx.businessId);
  const brId = toObjectId(branchId);
  const monthPrefix = getBusinessDate().slice(0, 7);

  const [rules, monthExpenses] = await Promise.all([
    RecurringExpense.find({ businessId, branchId: brId }).lean(),
    Expense.find({
      businessId,
      branchId: brId,
      businessDate: { $regex: `^${monthPrefix}` },
      deletedAt: null,
    }).lean(),
  ]);

  return rules.map((r: any) => {
    const matches = monthExpenses.filter(
      (e: any) => String(e.recurringId) === String(r._id) || e.category === r.category
    );
    return {
      ...r,
      loggedThisMonth: matches.length > 0,
      loggedCountThisMonth: matches.length,
    };
  });
}

export async function logRecurringExpenseThisMonth(
  ctx: RequestContext,
  branchId: string | Types.ObjectId,
  recurringId: string | Types.ObjectId,
  input: z.infer<typeof logRecurringExpenseSchema>
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  const businessId = toObjectId(ctx.businessId);
  const brId = toObjectId(branchId);
  const rec = await RecurringExpense.findOne({ _id: toObjectId(recurringId), businessId, branchId: brId });
  if (!rec) {
    throw new AppError(404, ErrorCode.RESOURCE_NOT_FOUND, 'Recurring expense not found');
  }

  const businessDate = input.businessDate || getBusinessDate();
  const monthPrefix = businessDate.slice(0, 7);
  const existing = await Expense.findOne({
    businessId,
    branchId: brId,
    businessDate: { $regex: `^${monthPrefix}` },
    deletedAt: null,
    $or: [{ recurringId: rec._id }, { category: rec.category }],
  }).lean();

  if (existing && !input.confirmDuplicate) {
    throw new AppError(
      409,
      ErrorCode.VALIDATION_ERROR,
      `An expense for ${rec.category} is already logged for ${monthPrefix} (${existing.businessDate}). Send confirmDuplicate: true to log another.`,
      {
        details: {
          duplicateWarning: true,
          existingExpenseId: existing._id,
          businessDate: existing.businessDate,
          amountPaise: existing.amountPaise,
        },
      }
    );
  }

  return createExpense(ctx, branchId, {
    category: rec.category as any,
    amountPaise: rec.amountPaise,
    mode: input.mode,
    paidFrom: input.paidFrom,
    businessDate,
    note: input.note || `Monthly recurring ${rec.category}`,
    recurringId: rec._id.toString(),
    confirmDuplicate: true,
  });
}

// ----------------------------------------------------
// Petty Cash
// ----------------------------------------------------

export async function createPettyCashEntry(
  ctx: RequestContext,
  branchId: string | Types.ObjectId,
  input: z.infer<typeof createPettyCashSchema>
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  const businessId = toObjectId(ctx.businessId);
  const brId = toObjectId(branchId);
  const businessDate = getBusinessDate();
  if (await DayClosure.exists({ businessId, branchId: brId, businessDate, status: 'approved' })) {
    throw new AppError(409, ErrorCode.DAY_CLOSED, 'Today is closed; reopen it to add petty-cash entries');
  }
  const entry = await PettyCashEntry.create({
    businessId,
    branchId: brId,
    businessDate,
    type: input.type,
    amountPaise: input.amountPaise,
    createdBy: toObjectId(ctx.userId),
    updatedBy: toObjectId(ctx.userId),
  });

  const pettyCashBalancePaise = await getPettyCashBalance(businessId, brId);
  const warning =
    pettyCashBalancePaise < 0
      ? `Petty cash balance is negative (Rs. ${Math.abs(pettyCashBalancePaise / 100).toFixed(2)})`
      : undefined;

  return {
    ...entry.toObject(),
    pettyCashBalancePaise,
    ...(warning ? { warning } : {}),
  };
}

export async function getPettyCashEntries(
  ctx: RequestContext,
  branchId: string | Types.ObjectId,
  businessDate?: string
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  const query: any = { businessId: toObjectId(ctx.businessId), branchId: toObjectId(branchId) };
  if (businessDate) query.businessDate = businessDate;

  return PettyCashEntry.find(query).sort({ createdAt: -1 });
}

// ----------------------------------------------------
// Day End Closures & Expected Computation (BR-06)
// ----------------------------------------------------

export async function calculateExpected(
  ctxOrBusinessId: RequestContext | Types.ObjectId | string,
  branchId: string | Types.ObjectId,
  businessDate: string
) {
  const businessId =
    typeof ctxOrBusinessId === 'object' && ctxOrBusinessId !== null && 'businessId' in ctxOrBusinessId
      ? ctxOrBusinessId.businessId!
      : (ctxOrBusinessId as string | Types.ObjectId);
  const bId = toObjectId(businessId);
  const brId = toObjectId(branchId);

  // 1. Opening Cash Float (explicit today's float -> prior approved carryForward -> branch default float)
  const floatEntry = await PettyCashEntry.findOne({
    businessId: bId,
    branchId: brId,
    businessDate,
    type: 'float',
  });
  let openingCashFloat = floatEntry ? floatEntry.amountPaise : 0;
  if (!floatEntry) {
    const prevClosure = await DayClosure.findOne({
      businessId: bId,
      branchId: brId,
      businessDate: { $lt: businessDate },
      status: 'approved',
      carryForwardPaise: { $ne: null },
    })
      .sort({ businessDate: -1 })
      .select('carryForwardPaise')
      .lean();
    if (prevClosure && prevClosure.carryForwardPaise !== undefined && prevClosure.carryForwardPaise !== null) {
      openingCashFloat = prevClosure.carryForwardPaise;
    } else {
      const branch = await Branch.findOne({ _id: brId, businessId: bId }).select('pettyCashFloatPaise');
      openingCashFloat = branch?.pettyCashFloatPaise || 0;
    }
  }

  // 2. Bills on this date
  const bills = await Bill.find({
    businessId: bId,
    branchId: brId,
    businessDate,
    status: { $in: ['paid', 'partly_paid', 'refunded', 'partly_refunded'] },
  });

  let cashSales = 0;
  let upiSales = 0;
  let cardSales = 0;
  let bankSales = 0;
  let cashTipsPaid = 0;
  let cashRefunds = 0;
  let upiRefunds = 0;
  let cardRefunds = 0;
  let bankRefunds = 0;

  for (const bill of bills) {
    for (const p of bill.payments) {
      if (p.mode === 'cash') cashSales += p.amountPaise;
      else if (p.mode === 'upi') upiSales += p.amountPaise;
      else if (p.mode === 'card') cardSales += p.amountPaise;
      else if (p.mode === 'bank') bankSales += p.amountPaise;
    }
    for (const tip of bill.tips || []) {
      if (tip.payout === 'cash_today') {
        cashTipsPaid += tip.amountPaise;
      }
    }
  }

  const refundedBills = await Bill.find({ businessId: bId, branchId: brId, 'refunds.businessDate': businessDate });
  for (const bill of refundedBills) {
    for (const r of bill.refunds || []) {
      if (r.businessDate !== businessDate) continue;
      if (r.mode === 'cash') cashRefunds += r.amountPaise;
      else if (r.mode === 'upi') upiRefunds += r.amountPaise;
      else if (r.mode === 'card') cardRefunds += r.amountPaise;
      else if (r.mode === 'bank') bankRefunds += r.amountPaise;
    }
  }

  // 3. Due Receipts collected on this date
  const dueReceipts = await DueReceipt.find({
    businessId: bId,
    branchId: brId,
    businessDate,
    status: { $ne: 'cancelled' },
  });

  let dueCash = 0;
  let dueUpi = 0;
  let dueCard = 0;
  let dueBank = 0;

  for (const dr of dueReceipts) {
    for (const p of dr.payments) {
      if (p.mode === 'cash') dueCash += p.amountPaise;
      else if (p.mode === 'upi') dueUpi += p.amountPaise;
      else if (p.mode === 'card') dueCard += p.amountPaise;
      else if (p.mode === 'bank') dueBank += p.amountPaise;
    }
  }

  // 4. Expenses paid in cash from till + salary advances paid from till
  const [expenses, tillAdvances] = await Promise.all([
    Expense.find({
      businessId: bId,
      branchId: brId,
      businessDate,
      deletedAt: null,
    }),
    Advance.find({
      businessId: bId,
      branchId: brId,
      date: businessDate,
      payFromTill: true,
    }),
  ]);

  let cashExpenses = 0;
  for (const exp of expenses) {
    if (exp.mode === 'cash' && exp.paidFrom === 'till') {
      cashExpenses += exp.amountPaise;
    }
  }
  const cashAdvancesPaid = tillAdvances.reduce((s, a) => s + (a.amountPaise || 0), 0);

  // 5. Cash deposits to bank/owner
  const deposits = await PettyCashEntry.find({
    businessId: bId,
    branchId: brId,
    businessDate,
    type: 'deposit',
  });

  let cashDeposits = 0;
  for (const dep of deposits) {
    cashDeposits += dep.amountPaise;
  }

  const expectedCash = openingCashFloat + cashSales + dueCash - cashRefunds - cashExpenses - cashAdvancesPaid - cashTipsPaid - cashDeposits;
  const expectedUpi = upiSales + dueUpi - upiRefunds;
  const expectedCard = cardSales + dueCard - cardRefunds;
  const expectedBank = bankSales + dueBank - bankRefunds;

  return {
    cashPaise: expectedCash,
    upiPaise: expectedUpi,
    cardPaise: expectedCard,
    bankPaise: expectedBank,
    breakdown: {
      openingCashFloat,
      cashSales,
      dueCash,
      cashRefunds,
      cashExpenses,
      cashAdvancesPaid,
      cashTipsPaid,
      cashDeposits,
      upiSales,
      dueUpi,
      upiRefunds,
      cardSales,
      dueCard,
      cardRefunds,
      bankSales,
      dueBank,
      bankRefunds,
    },
  };
}

function expectedChanged(saved: any, live: any): boolean {
  if (!saved) return true;
  return (
    (saved.cashPaise || 0) !== (live.cashPaise || 0) ||
    (saved.upiPaise || 0) !== (live.upiPaise || 0) ||
    (saved.cardPaise || 0) !== (live.cardPaise || 0) ||
    (saved.bankPaise || 0) !== (live.bankPaise || 0)
  );
}

export async function getDayClosure(
  ctx: RequestContext,
  branchId: string | Types.ObjectId,
  businessDate: string
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  const expected = await calculateExpected(ctx.businessId, branchId, businessDate);

  let closure = await DayClosure.findOne({
    businessId: toObjectId(ctx.businessId),
    branchId: toObjectId(branchId),
    businessDate,
  });

  if (!closure) {
    closure = await DayClosure.create({
      businessId: toObjectId(ctx.businessId),
      branchId: toObjectId(branchId),
      businessDate,
      expected: {
        cashPaise: expected.cashPaise,
        upiPaise: expected.upiPaise,
        cardPaise: expected.cardPaise,
        bankPaise: expected.bankPaise,
      },
      status: 'open',
      countStale: false,
      createdBy: toObjectId(ctx.userId),
      updatedBy: toObjectId(ctx.userId),
    });
  } else if (closure.status === 'open' || closure.status === 'submitted') {
    const changed = expectedChanged(closure.expected, expected);
    if (changed) {
      closure.expected = {
        cashPaise: expected.cashPaise,
        upiPaise: expected.upiPaise,
        cardPaise: expected.cardPaise,
        bankPaise: expected.bankPaise,
      };
      if (closure.counted) {
        // P0-8: Expected totals changed after submission/reopen -> mark old count stale, clear old "Matches" diff, require recount
        closure.countStale = true;
        closure.diff = undefined;
        if (closure.status === 'submitted') {
          closure.status = 'open';
        }
      }
      await closure.save();
    }
  }

  return { closure, breakdown: expected.breakdown };
}

export async function submitDayClosure(
  ctx: RequestContext,
  branchId: string | Types.ObjectId,
  businessDate: string,
  input: z.infer<typeof submitDayClosureSchema>
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  let closure = await DayClosure.findOne({
    businessId: toObjectId(ctx.businessId),
    branchId: toObjectId(branchId),
    businessDate,
  });

  if (closure && closure.status === 'approved') {
    throw new AppError(409, ErrorCode.DAY_CLOSED, 'Cannot resubmit an approved day closure');
  }
  if (businessDate > getBusinessDate()) {
    throw new AppError(422, ErrorCode.VALIDATION_ERROR, 'A future day cannot be closed');
  }
  // Note count × face value must equal the counted cash
  const unknown = Object.keys(input.denominations).filter((k) => !DENOMINATIONS.includes(k));
  if (unknown.length) {
    throw new AppError(400, ErrorCode.VALIDATION_ERROR, `Unknown denomination(s): ${unknown.join(', ')}`, { fields: { denominations: `Use ${DENOMINATIONS.join(', ')}` } });
  }
  const denominationTotal = Object.entries(input.denominations).reduce((total, [note, count]) => total + Number(note) * 100 * count, 0);
  if (denominationTotal !== input.cashPaise) {
    throw new AppError(400, ErrorCode.VALIDATION_ERROR, 'The note count does not add up to the counted cash', {
      fields: { denominations: `Notes add up to Rs. ${(denominationTotal / 100).toFixed(2)}, counted cash is Rs. ${(input.cashPaise / 100).toFixed(2)}` },
      details: { denominationTotalPaise: denominationTotal, cashPaise: input.cashPaise },
    });
  }

  const depositPaise = input.depositPaise ?? 0;
  const carryForwardPaise = input.carryForwardPaise;
  if (carryForwardPaise !== undefined && depositPaise + carryForwardPaise > input.cashPaise) {
    throw new AppError(422, ErrorCode.VALIDATION_ERROR, 'Cash deposit plus carry-forward float cannot exceed counted cash');
  }

  const expected = await calculateExpected(ctx.businessId, branchId, businessDate);

  const countedBank = input.bankPaise ?? expected.bankPaise;
  const diffCash = input.cashPaise - expected.cashPaise;
  const diffUpi = input.upiPaise - expected.upiPaise;
  const diffCard = input.cardPaise - expected.cardPaise;
  const diffBank = countedBank - expected.bankPaise;

  if ((diffCash !== 0 || diffUpi !== 0 || diffCard !== 0 || diffBank !== 0) && !input.diffReason) {
    throw new AppError(
      400,
      ErrorCode.BAD_REQUEST,
      'A reason is mandatory when there is a cash, UPI, card, or bank discrepancy',
      { fields: { diffReason: 'Explain the difference' } }
    );
  }

  if (!closure) {
    closure = new DayClosure({
      businessId: toObjectId(ctx.businessId),
      branchId: toObjectId(branchId),
      businessDate,
      createdBy: toObjectId(ctx.userId),
    });
  }

  closure.expected = {
    cashPaise: expected.cashPaise,
    upiPaise: expected.upiPaise,
    cardPaise: expected.cardPaise,
    bankPaise: expected.bankPaise,
  };
  closure.counted = {
    cashPaise: input.cashPaise,
    denominations: input.denominations,
    upiPaise: input.upiPaise,
    cardPaise: input.cardPaise,
    bankPaise: countedBank,
  };
  closure.diff = {
    cashPaise: diffCash,
    upiPaise: diffUpi,
    cardPaise: diffCard,
    bankPaise: diffBank,
  };
  closure.diffReason = input.diffReason;
  closure.countStale = false;
  if (input.depositPaise !== undefined) closure.depositPaise = input.depositPaise;
  if (input.carryForwardPaise !== undefined) closure.carryForwardPaise = input.carryForwardPaise;
  closure.status = 'submitted';
  closure.submittedBy = toObjectId(ctx.userId);
  (closure as any).updatedBy = toObjectId(ctx.userId);

  await closure.save();

  await logAction({
    businessId: toObjectId(ctx.businessId),
    branchId: toObjectId(branchId),
    actorId: toObjectId(ctx.userId),
    actorRole: ctx.role,
    action: 'day_closure.submitted',
    targetType: 'dayClosure',
    targetId: closure._id,
    meta: { businessDate, diff: closure.diff, diffReason: input.diffReason, depositPaise: closure.depositPaise, carryForwardPaise: closure.carryForwardPaise },
  });

  return closure;
}

export async function approveDayClosure(
  ctx: RequestContext,
  branchId: string | Types.ObjectId,
  businessDate: string
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  const businessId = toObjectId(ctx.businessId);
  const brId = toObjectId(branchId);

  const closure = await DayClosure.findOne({
    businessId,
    branchId: brId,
    businessDate,
  });

  if (!closure) {
    throw new AppError(404, ErrorCode.RESOURCE_NOT_FOUND, 'Day closure not found');
  }

  if (closure.status !== 'submitted') {
    throw new AppError(422, ErrorCode.INVALID_TRANSITION, closure.status === 'approved' ? 'This day is already approved' : 'Submit the day-end count before approving it');
  }

  // P0-8: Re-check expected before approval so stale counts cannot be approved
  const liveExpected = await calculateExpected(businessId, brId, businessDate);
  if (closure.countStale || expectedChanged(closure.expected, liveExpected)) {
    closure.expected = {
      cashPaise: liveExpected.cashPaise,
      upiPaise: liveExpected.upiPaise,
      cardPaise: liveExpected.cardPaise,
      bankPaise: liveExpected.bankPaise,
    };
    closure.countStale = true;
    closure.diff = undefined;
    closure.status = 'open';
    await closure.save();
    throw new AppError(409, ErrorCode.VALIDATION_ERROR, 'Expected totals changed after submission; recount and resubmit before approving');
  }

  closure.status = 'approved';
  closure.approvedBy = toObjectId(ctx.userId);
  closure.approvedAt = new Date();
  (closure as any).updatedBy = toObjectId(ctx.userId);

  // P2-19: Record cash deposit & next day's opening float if specified
  if (closure.depositPaise && closure.depositPaise > 0) {
    await PettyCashEntry.create({
      businessId,
      branchId: brId,
      businessDate,
      type: 'deposit',
      amountPaise: closure.depositPaise,
      createdBy: toObjectId(ctx.userId),
      updatedBy: toObjectId(ctx.userId),
    });
  }
  if (closure.carryForwardPaise !== undefined && closure.carryForwardPaise !== null) {
    const nextDate = addDays(businessDate, 1);
    await PettyCashEntry.findOneAndUpdate(
      { businessId, branchId: brId, businessDate: nextDate, type: 'float' },
      {
        $set: { amountPaise: closure.carryForwardPaise, updatedBy: toObjectId(ctx.userId) },
        $setOnInsert: { businessId, branchId: brId, businessDate: nextDate, type: 'float', createdBy: toObjectId(ctx.userId) },
      },
      { upsert: true }
    );
  }

  const branch = await Branch.findOne({ _id: brId, businessId });
  const pdfBuffer = await generateDayEndPdf({
    businessDate,
    branchName: branch?.name || 'Branch',
    expectedCashPaise: closure.expected.cashPaise,
    countedCashPaise: closure.counted?.cashPaise || closure.expected.cashPaise,
    diffCashPaise: closure.diff?.cashPaise || 0,
    upiPaise: closure.expected.upiPaise,
    cardPaise: closure.expected.cardPaise,
  });

  const pdfKey = `dayend/${ctx.businessId}/${branchId}/${businessDate}.pdf`;
  await uploadPdf(pdfKey, pdfBuffer);

  closure.report = {
    sentAt: new Date(),
    pdfKey,
    closedAtSend: true,
  };

  await closure.save();

  await logAction({
    businessId,
    branchId: brId,
    actorId: toObjectId(ctx.userId),
    actorRole: ctx.role,
    action: 'day_closure.approved',
    targetType: 'dayClosure',
    targetId: closure._id,
    meta: { businessDate, pdfKey },
  });

  dayEndReportQueue().add(
    'report',
    {
      businessId: ctx.businessId,
      branchId: branchId.toString(),
      date: businessDate,
    },
    { jobId: `dayend_approved_${branchId}_${businessDate}` }
  ).catch((err) => {
    logger.warn({ err, branchId, businessDate }, 'Failed to queue day-end report on day closure approval');
  });

  return closure;
}

export async function reopenDayClosure(
  ctx: RequestContext,
  branchId: string | Types.ObjectId,
  businessDate: string,
  input: z.infer<typeof reopenDayClosureSchema>
) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }

  if (!hasPermission(ctx, 'manageFinance')) {
    throw new AppError(403, ErrorCode.FORBIDDEN, 'Only the owner (or a manager with finance access) can reopen an approved day closure');
  }

  const closure = await DayClosure.findOne({
    businessId: toObjectId(ctx.businessId),
    branchId: toObjectId(branchId),
    businessDate,
  });

  if (!closure) {
    throw new AppError(404, ErrorCode.RESOURCE_NOT_FOUND, 'Day closure not found');
  }
  if (closure.status !== 'approved') {
    throw new AppError(422, ErrorCode.INVALID_TRANSITION, 'Only an approved day can be reopened');
  }
  closure.status = 'open';
  // P0-8: Invalidate previous count/match status on reopen so UI requires a fresh recount
  closure.countStale = true;
  closure.diff = undefined;
  closure.diffReason = undefined;
  closure.reopenLog.push({
    by: toObjectId(ctx.userId),
    at: new Date(),
    reason: input.reason,
  });
  (closure as any).updatedBy = toObjectId(ctx.userId);

  await closure.save();

  await logAction({
    businessId: toObjectId(ctx.businessId),
    branchId: toObjectId(branchId),
    actorId: toObjectId(ctx.userId),
    actorRole: ctx.role,
    action: 'day_closure.reopened',
    targetType: 'dayClosure',
    targetId: closure._id,
    meta: { businessDate, reason: input.reason },
  });

  return closure;
}

export async function getDayEndReportLogs(ctx: RequestContext, branchId?: string, limit = 30) {
  if (!ctx.businessId) {
    throw new AppError(400, ErrorCode.TENANT_SCOPE_MISSING, 'Business context missing');
  }
  const businessId = toObjectId(ctx.businessId);
  const { AutomationSend, WaMessage, Branch } = await import('../models');

  const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const prefix = branchId ? `^dayend_report:${branchId}:` : '^dayend_report:';
  const sends = await AutomationSend.find({ businessId, _id: { $regex: prefix } })
    .sort({ at: -1 })
    .limit(safeLimit)
    .lean();

  if (sends.length === 0) return [];

  const messageIds = sends.map((s) => s.messageId);
  const [messages, branches] = await Promise.all([
    WaMessage.find({ _id: { $in: messageIds }, businessId }).select('status error kind createdAt updatedAt').lean(),
    Branch.find({ businessId }).select('name').lean(),
  ]);

  const msgById = new Map(messages.map((m) => [m._id.toString(), m]));
  const branchById = new Map(branches.map((b) => [b._id.toString(), b.name]));

  return sends.map((s) => {
    const [, brId = '', dateStr = ''] = String(s._id).split(':');
    const msg = msgById.get(s.messageId.toString());
    return {
      id: s._id,
      branchId: brId,
      branchName: branchById.get(brId) || 'Branch',
      businessDate: dateStr,
      messageId: s.messageId,
      status: msg?.status || 'unknown',
      error: msg?.error || null,
      kind: msg?.kind || null,
      queuedAt: s.at,
      updatedAt: msg?.updatedAt || s.at,
    };
  });
}
