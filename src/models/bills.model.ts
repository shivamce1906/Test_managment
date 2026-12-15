import { Schema, model, Document, Types } from 'mongoose';
import { tenantScopePlugin } from './plugins/tenantScope.plugin';
import { baseFieldsPlugin } from './plugins/baseFields.plugin';

export interface IBillLine {
  _id?: Types.ObjectId;
  kind: 'service' | 'product' | 'membership' | 'package' | 'wallet_topup' | 'voucher';
  refId: Types.ObjectId;
  variantId?: Types.ObjectId;
  variantName?: string;
  name: string;
  hsnSac?: string;
  qty: number;
  unitPricePaise: number;
  lineDiscount?: {
    type: 'amount' | 'pct';
    value: number;
  };
  discountPaise: number;
  taxablePaise: number;
  recognizedRevenuePaise?: number;
  gstBps: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
  refundedQty?: number;
  refundedPaise?: number;
  voucherCodes?: string[];
  staff: {
    staffId: Types.ObjectId;
    name: string;
    splitBps: number;
    commissionPaise: number;
    refundedCommissionPaise?: number;
  }[];
  consumablesUsed?: {
    productId: Types.ObjectId;
    qty: number;
    costPaise: number;
  }[];
}

export interface IBillRedemption {
  kind: 'package' | 'membership' | 'loyalty' | 'voucher';
  refId: Types.ObjectId;
  lineId?: Types.ObjectId;
  points?: number;
  amountPaise: number;
}

export interface IBillPayment {
  mode: 'cash' | 'upi' | 'card' | 'wallet' | 'bank';
  amountPaise: number;
  businessDate: string;
  tenderedPaise?: number;
  ref?: string;
  at: Date;
}

export interface IBillTip {
  staffId: Types.ObjectId;
  staffName: string;
  amountPaise: number;
  payout: 'cash_today' | 'payroll';
}

export interface IBillTotals {
  grossPaise: number;
  discountPaise: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  roundOffPaise: number;
  totalPaise: number;
  voucherAppliedPaise?: number;
  prepaidLiabilityPaise?: number;
  recognizedRevenuePaise?: number;
  paidPaise: number;
  duePaise: number;
}

export interface IBillRefundLine {
  lineId: Types.ObjectId;
  name: string;
  kind: string;
  qty: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
  commissionReversedPaise: number;
}

export interface IBillRefund {
  creditNoteNo?: string;
  amountPaise: number;
  mode: string;
  reason: string;
  by: Types.ObjectId;
  at: Date;
  businessDate: string;
  lines?: IBillRefundLine[];
}

export interface IBill extends Document {
  businessId: Types.ObjectId;
  branchId: Types.ObjectId;
  invoiceNo: string;
  fy: string;
  businessDate: string;
  customerId: Types.ObjectId;
  customerSnap: {
    name: string;
    phone: string;
    gstin?: string;
  };
  billedByStaffId?: Types.ObjectId;
  billedByName: string;
  appointmentId?: Types.ObjectId;
  gstApplied: boolean;
  pricesInclusive: boolean;
  lines: IBillLine[];
  billDiscount?: {
    type: 'amount' | 'pct';
    value: number;
  };
  redemptions: IBillRedemption[];
  totals: IBillTotals;
  payments: IBillPayment[];
  tips: IBillTip[];
  status: 'awaiting_approval' | 'rejected' | 'paid' | 'partly_paid' | 'cancelled' | 'refunded' | 'partly_refunded';
  approval?: {
    reasons: ('discount_over_limit' | 'partly_paid')[];
    requestedAt: Date;
    requestedBy?: Types.ObjectId;
    decidedBy?: Types.ObjectId;
    decidedAt?: Date;
    rejectReason?: string;
  };
  version: number;
  cancel?: {
    by: Types.ObjectId;
    at: Date;
    reason: string;
  };
  refunds: IBillRefund[];
  marketingOffer?: {
    offerId?: Types.ObjectId;
    code?: string;
    campaignId?: Types.ObjectId;
    discountPaise?: number;
  };
  payrollRunId?: Types.ObjectId;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
  __v: number;
}

const billSchema = new Schema<IBill>(
  {
    branchId: { type: Schema.Types.ObjectId, ref: 'branches', required: true },
    invoiceNo: { type: String, required: true },
    fy: { type: String, required: true },
    businessDate: { type: String, required: true },
    customerId: { type: Schema.Types.ObjectId, ref: 'customers', required: true },
    customerSnap: {
      name: { type: String, required: true },
      phone: { type: String, required: true },
      gstin: { type: String },
    },
    billedByStaffId: { type: Schema.Types.ObjectId, ref: 'staff' },
    billedByName: { type: String, required: true },
    appointmentId: { type: Schema.Types.ObjectId, ref: 'appointments' },
    gstApplied: { type: Boolean, required: true },
    pricesInclusive: { type: Boolean, required: true },
    lines: [
      {
        kind: {
          type: String,
          enum: ['service', 'product', 'membership', 'package', 'wallet_topup', 'voucher'],
          required: true,
        },
        refId: { type: Schema.Types.ObjectId, required: true },
        variantId: { type: Schema.Types.ObjectId },
        variantName: { type: String },
        name: { type: String, required: true },
        hsnSac: { type: String },
        qty: { type: Number, required: true },
        unitPricePaise: { type: Number, required: true },
        lineDiscount: {
          type: { type: String, enum: ['amount', 'pct'] },
          value: { type: Number },
        },
        discountPaise: { type: Number, default: 0, required: true },
        taxablePaise: { type: Number, required: true },
        recognizedRevenuePaise: { type: Number, default: 0 },
        gstBps: { type: Number, default: 0, required: true },
        cgstPaise: { type: Number, default: 0, required: true },
        sgstPaise: { type: Number, default: 0, required: true },
        totalPaise: { type: Number, required: true },
        refundedQty: { type: Number, default: 0 },
        refundedPaise: { type: Number, default: 0 },
        voucherCodes: [{ type: String }],
        staff: [
          {
            staffId: { type: Schema.Types.ObjectId, ref: 'staff', required: true },
            name: { type: String, required: true },
            splitBps: { type: Number, required: true },
            commissionPaise: { type: Number, default: 0, required: true },
            refundedCommissionPaise: { type: Number, default: 0 },
          },
        ],
        consumablesUsed: [
          {
            productId: { type: Schema.Types.ObjectId, ref: 'products', required: true },
            qty: { type: Number, required: true },
            costPaise: { type: Number, required: true },
          },
        ],
      },
    ],
    billDiscount: {
      type: { type: String, enum: ['amount', 'pct'] },
      value: { type: Number },
    },
    redemptions: [
      {
        kind: { type: String, enum: ['package', 'membership', 'loyalty', 'voucher'], required: true },
        refId: { type: Schema.Types.ObjectId, required: true },
        lineId: { type: Schema.Types.ObjectId },
        points: { type: Number },
        amountPaise: { type: Number, required: true },
      },
    ],
    totals: {
      grossPaise: { type: Number, required: true },
      discountPaise: { type: Number, default: 0, required: true },
      taxablePaise: { type: Number, required: true },
      cgstPaise: { type: Number, default: 0, required: true },
      sgstPaise: { type: Number, default: 0, required: true },
      roundOffPaise: { type: Number, default: 0, required: true },
      totalPaise: { type: Number, required: true },
      voucherAppliedPaise: { type: Number, default: 0 },
      prepaidLiabilityPaise: { type: Number, default: 0 },
      recognizedRevenuePaise: { type: Number, default: 0 },
      paidPaise: { type: Number, default: 0, required: true },
      duePaise: { type: Number, default: 0, required: true },
    },
    payments: [
      {
        mode: { type: String, enum: ['cash', 'upi', 'card', 'wallet', 'bank'], required: true },
        amountPaise: { type: Number, required: true },
        businessDate: { type: String, required: true },
        tenderedPaise: { type: Number },
        ref: { type: String },
        at: { type: Date, default: Date.now, required: true },
      },
    ],
    tips: [
      {
        staffId: { type: Schema.Types.ObjectId, ref: 'staff', required: true },
        staffName: { type: String, required: true },
        amountPaise: { type: Number, required: true },
        payout: { type: String, enum: ['cash_today', 'payroll'], required: true },
      },
    ],
    status: {
      type: String,
      enum: ['awaiting_approval', 'rejected', 'paid', 'partly_paid', 'cancelled', 'refunded', 'partly_refunded'],
      default: 'paid',
      required: true,
    },
    approval: {
      reasons: [{ type: String, enum: ['discount_over_limit', 'partly_paid'] }],
      requestedAt: { type: Date },
      requestedBy: { type: Schema.Types.ObjectId, ref: 'users' },
      decidedBy: { type: Schema.Types.ObjectId, ref: 'users' },
      decidedAt: { type: Date },
      rejectReason: { type: String },
    },
    version: { type: Number, default: 1, required: true },
    cancel: {
      by: { type: Schema.Types.ObjectId, ref: 'users' },
      at: { type: Date },
      reason: { type: String },
    },
    refunds: [
      {
        creditNoteNo: { type: String },
        amountPaise: { type: Number, required: true },
        mode: { type: String, required: true },
        reason: { type: String, required: true },
        lines: [
          {
            lineId: { type: Schema.Types.ObjectId, required: true },
            name: { type: String },
            kind: { type: String },
            qty: { type: Number, required: true },
            taxablePaise: { type: Number },
            cgstPaise: { type: Number },
            sgstPaise: { type: Number },
            totalPaise: { type: Number, required: true },
            commissionReversedPaise: { type: Number },
          },
        ],
        by: { type: Schema.Types.ObjectId, ref: 'users', required: true },
        at: { type: Date, default: Date.now, required: true },
        businessDate: { type: String, required: true },
      },
    ],
    marketingOffer: {
      offerId: { type: Schema.Types.ObjectId, ref: 'marketingOffers' },
      code: { type: String },
      campaignId: { type: Schema.Types.ObjectId, ref: 'campaigns' },
      discountPaise: { type: Number, default: 0 },
    },
    idempotencyKey: { type: String, required: true },
    payrollRunId: { type: Schema.Types.ObjectId, ref: 'payroll_runs' },
  },
  {
    collection: 'bills',
    timestamps: true,
  }
);

billSchema.plugin(tenantScopePlugin);

billSchema.index({ businessId: 1, invoiceNo: 1 }, { unique: true });
billSchema.index({ businessId: 1, idempotencyKey: 1 }, { unique: true });
billSchema.index({ businessId: 1, branchId: 1, businessDate: -1 });
// Refunds are reported on the day they were paid out (sales-summary)
billSchema.index({ businessId: 1, 'refunds.businessDate': 1 });
billSchema.index({ businessId: 1, customerId: 1, businessDate: -1 });
billSchema.index({ businessId: 1, status: 1, branchId: 1 });
billSchema.index({ businessId: 1, branchId: 1, 'payments.businessDate': 1 });
billSchema.index({ businessId: 1, branchId: 1, 'refunds.businessDate': 1 }, { sparse: true });

export const Bill = model<IBill>('bills', billSchema);
