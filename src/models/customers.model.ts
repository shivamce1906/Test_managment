import { Schema, model, Document, Types } from 'mongoose';
import { tenantScopePlugin } from './plugins/tenantScope.plugin';
import { baseFieldsPlugin } from './plugins/baseFields.plugin';

export interface ICustomer extends Document {
  businessId: Types.ObjectId;
  name: string;
  phone: string;
  altPhones: string[];
  email?: string;
  gender?: 'male' | 'female' | 'other';
  dob?: string;
  anniversary?: string;
  address?: {
    line1: string;
    line2?: string;
    city: string;
    state: string;
    pincode: string;
  };
  /** 'import' is set only by the Super Admin data import (not selectable in the API) */
  source: 'walk_in' | 'phone' | 'whatsapp' | 'referral' | 'import';
  referredBy?: Types.ObjectId;
  tags: string[];
  waOptIn: boolean;
  doNotMessage: boolean;
  notes?: string;
  serviceNotes: {
    date: string;
    staffId?: Types.ObjectId;
    text: string;
    colourFormula?: string;
  }[];
  stats: {
    firstVisit?: string;
    lastVisit?: string;
    visits: number;
    spendPaise: number;
    noShows: number;
    favServiceId?: Types.ObjectId;
    favStaffId?: Types.ObjectId;
  };
  walletBalancePaise: number;
  loyaltyPoints: number;
  duePaise: number;
  mergedInto?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date;
  __v: number;
}

const customerSchema = new Schema<ICustomer>(
  {
    name: { type: String, required: true },
    phone: { type: String, required: true },
    altPhones: [{ type: String }],
    email: { type: String },
    gender: { type: String, enum: ['male', 'female', 'other'] },
    dob: { type: String },
    anniversary: { type: String },
    address: {
      line1: { type: String },
      line2: { type: String },
      city: { type: String },
      state: { type: String },
      pincode: { type: String },
    },
    source: { type: String, enum: ['walk_in', 'phone', 'whatsapp', 'referral', 'import'], default: 'walk_in', required: true },
    referredBy: { type: Schema.Types.ObjectId, ref: 'customers' },
    tags: {
      type: [{ type: String }],
      set: (vals: string[]) =>
        Array.isArray(vals) ? [...new Set(vals.map((t) => String(t).trim().toLowerCase()).filter(Boolean))] : [],
    },
    waOptIn: { type: Boolean, default: true, required: true },
    doNotMessage: { type: Boolean, default: false, required: true },
    notes: { type: String },
    serviceNotes: [
      {
        date: { type: String, required: true },
        staffId: { type: Schema.Types.ObjectId, ref: 'staff' },
        text: { type: String, required: true },
        colourFormula: { type: String },
      },
    ],
    stats: {
      firstVisit: { type: String },
      lastVisit: { type: String },
      visits: { type: Number, default: 0, required: true },
      spendPaise: { type: Number, default: 0, required: true },
      noShows: { type: Number, default: 0, required: true },
      favServiceId: { type: Schema.Types.ObjectId, ref: 'services' },
      favStaffId: { type: Schema.Types.ObjectId, ref: 'staff' },
    },
    walletBalancePaise: { type: Number, default: 0, required: true },
    loyaltyPoints: { type: Number, default: 0, required: true },
    duePaise: { type: Number, default: 0, required: true },
    mergedInto: { type: Schema.Types.ObjectId, ref: 'customers' },
  },
  {
    collection: 'customers',
  }
);

customerSchema.plugin(baseFieldsPlugin);
customerSchema.plugin(tenantScopePlugin);

/**
 * Remember the counters as they were read, so billing can write only its changes atomically
 * ($inc) instead of overwriting the whole document (see persistCustomerChanges in billing).
 */
customerSchema.post('init', function (this: any) {
  this.$locals.loadedCounters = {
    walletBalancePaise: this.walletBalancePaise || 0,
    loyaltyPoints: this.loyaltyPoints || 0,
    duePaise: this.duePaise || 0,
    visits: this.stats?.visits || 0,
    spendPaise: this.stats?.spendPaise || 0,
    firstVisit: this.stats?.firstVisit,
    lastVisit: this.stats?.lastVisit,
  };
});

customerSchema.index({ businessId: 1, phone: 1 }, { unique: true });
customerSchema.index({ businessId: 1, altPhones: 1 });
customerSchema.index({ businessId: 1, 'stats.lastVisit': 1 });
customerSchema.index({ businessId: 1, dob: 1 });
customerSchema.index({ businessId: 1, name: 'text' });

export const Customer = model<ICustomer>('customers', customerSchema);
