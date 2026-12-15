import { z } from 'zod';
import { objectIdSchema, isoDateSchema } from './common.schema';

export const EXPENSE_CATEGORIES = ['rent', 'electricity', 'tea_snacks', 'repairs', 'marketing', 'other'] as const;

export const createExpenseSchema = z.object({
  category: z.enum(EXPENSE_CATEGORIES),
  amountPaise: z.number().int().positive('Amount must be positive'),
  mode: z.enum(['cash', 'upi', 'card', 'bank']),
  paidFrom: z.enum(['till', 'petty_cash', 'bank']),
  note: z.string().optional(),
  receiptKey: z.string().optional(),
  recurringId: objectIdSchema.optional(),
  businessDate: isoDateSchema.optional(),
  confirmDuplicate: z.boolean().optional(),
});

export const updateExpenseSchema = createExpenseSchema.partial();

export const listExpensesQuerySchema = z.object({
  date: isoDateSchema.optional(),
  from: isoDateSchema.optional(),
  to: isoDateSchema.optional(),
  category: z.enum(EXPENSE_CATEGORIES).optional(),
});

export const closureParamsSchema = z.object({ branchId: objectIdSchema, date: isoDateSchema });
export const pettyCashQuerySchema = z.object({ date: isoDateSchema.optional() });

export const createRecurringExpenseSchema = z.object({
  category: z.enum(EXPENSE_CATEGORIES),
  amountPaise: z.number().int().positive(),
  dayOfMonth: z.number().int().min(1).max(31),
  active: z.boolean().default(true),
});

export const logRecurringExpenseSchema = z.object({
  mode: z.enum(['cash', 'upi', 'card', 'bank']).default('bank'),
  paidFrom: z.enum(['till', 'petty_cash', 'bank']).default('bank'),
  businessDate: isoDateSchema.optional(),
  note: z.string().optional(),
  confirmDuplicate: z.boolean().optional(),
});

export const createPettyCashSchema = z.object({
  type: z.enum(['float', 'topup', 'expense', 'deposit']),
  amountPaise: z.number().int().positive(),
});

// denominations: { "500": 4, "100": 3 } = four Rs. 500 notes and three Rs. 100 notes
export const submitDayClosureSchema = z.object({
  denominations: z.record(z.number().int().nonnegative()),
  cashPaise: z.number().int().nonnegative(),
  upiPaise: z.number().int().nonnegative(),
  cardPaise: z.number().int().nonnegative(),
  bankPaise: z.number().int().nonnegative().optional(),
  depositPaise: z.number().int().nonnegative().optional(),
  carryForwardPaise: z.number().int().nonnegative().optional(),
  diffReason: z.string().optional(),
});

export const approveDayClosureSchema = z.object({});

export const reopenDayClosureSchema = z.object({
  reason: z.string().min(1, 'Reason is mandatory for reopening a closed day'),
});
