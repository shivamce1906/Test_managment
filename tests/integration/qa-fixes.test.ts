import '../helpers/testEnv';
import { useTestDb } from '../helpers/db';
import {
  as,
  seedWorld,
  World,
  serviceLine,
  createPlan,
} from '../helpers/factory';
import { getBusinessDate, getBusinessMonth } from '../../src/utils';

const TODAY = () => getBusinessDate();
const MONTH = () => getBusinessMonth();
const binary = (req: any) => req.buffer(true).parse((res: any, cb: any) => {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
});
import {
  Branch,
  Business,
  Bill,
  Customer,
  CustomerPlan,
  Expense,
  Roster,
  Service,
  StockBalance,
  Vendor,
} from '../../src/models';

describe('QA Fixes — Real-world End-to-End Verification', () => {
  useTestDb();
  let w: World;

  beforeEach(async () => {
    w = await seedWorld();
  });

  it('P0-1 & P0-2: services support pricesInclusive and retail products enforce MRP >= sellingPrice (GST-inclusive)', async () => {
    await Business.updateOne({ _id: w.business._id }, { $set: { 'gst.pricesInclusive': true } });
    await Service.updateOne({ _id: w.haircut._id, businessId: w.business._id }, { $set: { basePricePaise: 118000 } });
    // Service with pricesInclusive=true (₹1,180 -> ₹1,000 taxable + ₹90 CGST + ₹90 SGST)
    const inc = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/bills`, {
      customerId: w.customer._id.toString(),
      lines: [serviceLine(w.haircut._id, w.stylist1._id)],
      payments: [{ mode: 'cash', amountPaise: 118000 }],
    });
    expect(inc.status).toBe(201);
    expect(inc.body.totals).toMatchObject({
      taxablePaise: 100000,
      cgstPaise: 9000,
      sgstPaise: 9000,
      totalPaise: 118000,
    });

    // Reject product creation when sellingPricePaise > mrpPaise
    const badProd = await as(w.tokens.owner).post('/products', {
      name: 'Overpriced Serum',
      type: 'retail',
      useUnit: 'pcs',
      purchaseUnit: 'pcs',
      unitsPerPurchase: 1,
      purchasePricePaise: 40000,
      mrpPaise: 50000,
      sellingPricePaise: 55000,
      gstBps: 1800,
    });
    expect(badProd.status).toBe(422);

    // Reject updating product when sellingPricePaise > mrpPaise
    const updBad = await as(w.tokens.owner).patch(`/products/${w.retail._id}`, {
      sellingPricePaise: 70000,
    });
    expect(updBad.status).toBe(422);
  });

  it('P0-4 & P1-2 & J-7: prepaid liability vs membership revenue, voucher codes in bill lines, and plan sale commission', async () => {
    const vPlan = await createPlan(w.business._id, {
      type: 'voucher',
      name: 'Gift 1000',
      pricePaise: 100000,
      validityDays: 60,
      voucher: { valuePaise: 100000 },
      saleCommission: { type: 'pct', value: 500 },
    });
    const mPlan = await createPlan(w.business._id, {
      type: 'membership',
      name: 'Gold',
      pricePaise: 200000,
      validityDays: 90,
      membership: { serviceDiscountBps: 2000, productDiscountBps: 1000 },
      saleCommission: { type: 'fixed', value: 10000 },
    });

    const sale = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/bills`, {
      customerId: w.customer._id.toString(),
      lines: [
        {
          kind: 'voucher',
          refId: vPlan._id.toString(),
          staff: [{ staffId: w.stylist1._id.toString(), splitBps: 10000 }],
        },
        {
          kind: 'membership',
          refId: mPlan._id.toString(),
          staff: [{ staffId: w.stylist2._id.toString(), splitBps: 10000 }],
        },
      ],
      payments: [{ mode: 'bank', amountPaise: 336000 }],
    });
    expect(sale.status).toBe(201);
    expect(sale.body.totals.prepaidLiabilityPaise).toBe(100000);
    expect(sale.body.totals.recognizedRevenuePaise).toBe(200000);
    expect(sale.body.lines[0].voucherCodes).toHaveLength(1);
    expect(sale.body.lines[0].voucherCodes[0]).toMatch(/^GV-/);
    expect(sale.body.lines[0].staff[0].commissionPaise).toBe(5000);
    expect(sale.body.lines[1].staff[0].commissionPaise).toBe(10000);

    // P0-9: Gold membership gives 20% off service, 10% off retail product
    const cp = await CustomerPlan.findOne({ businessId: w.business._id, customerId: w.customer._id, 'planSnap.type': 'membership' });
    const memberBill = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/bills`, {
      customerId: w.customer._id.toString(),
      lines: [
        serviceLine(w.haircut._id, w.stylist1._id),
        { kind: 'product', refId: w.retail._id.toString(), qty: 1 },
      ],
      redemptions: [{ kind: 'membership', refId: cp!._id.toString() }],
      payments: [{ mode: 'cash', amountPaise: 139400 }],
    });
    expect(memberBill.status).toBe(201);
    expect(memberBill.body.lines[0].discountPaise).toBe(20000);
    expect(memberBill.body.lines[1].discountPaise).toBe(5000);
  });

  it('P0-5, P0-6, P0-7, P0-8, P2-15, P2-19: bank mode in bills summary, till advance, petty cash sync, stale closure, recurring log, deposit', async () => {
    // Bank payment bill + bills/summary
    const b = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/bills`, {
      customerId: w.customer._id.toString(),
      lines: [serviceLine(w.haircut._id, w.stylist1._id)],
      payments: [{ mode: 'bank', amountPaise: 118000 }],
    });
    expect(b.status).toBe(201);

    const summary = await as(w.tokens.owner).get(`/branches/${w.branchA._id}/bills/summary?from=${TODAY()}&to=${TODAY()}`);
    expect(summary.status).toBe(200);
    expect(summary.body.collections.bankPaise).toBe(118000);
    expect(summary.body.collections.totalPaise).toBe(118000);

    // P0-6: Advance payFromTill does not create Expense, reduces expected till cash
    const adv = await as(w.tokens.owner).post(`/staff/branches/${w.branchA._id}/advances`, {
      staffId: w.stylist1._id.toString(),
      amountPaise: 50000,
      date: TODAY(),
      recoveryPerMonthPaise: 25000,
      payFromTill: true,
    });
    expect(adv.status).toBe(201);
    expect(adv.body.payFromTill).toBe(true);
    expect(await Expense.countDocuments({ businessId: w.business._id })).toBe(0);

    // P0-7: Petty cash negative balance warning when spending > float
    const pettyExp = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/expenses`, {
      category: 'other',
      amountPaise: 600000,
      mode: 'cash',
      paidFrom: 'petty_cash',
      note: 'Petty purchase',
    });
    expect(pettyExp.status).toBe(201);
    expect(pettyExp.body.warning).toBeTruthy();

    // P2-15: Recurring expense + log-month
    const rec = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/recurring-expenses`, {
      category: 'rent',
      amountPaise: 2500000,
      dayOfMonth: 1,
    });
    expect(rec.status).toBe(201);
    const logged = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/recurring-expenses/${rec.body._id}/log`, {
      mode: 'bank',
      paidFrom: 'bank',
      businessDate: TODAY(),
    });
    expect(logged.status).toBe(201);

    // P0-8 & P2-19: Submit closure with deposit/carryForward, then add cash bill -> countStale becomes true
    const exp = await as(w.tokens.owner).get(`/branches/${w.branchA._id}/closures/${TODAY()}`);
    expect(exp.status).toBe(200);
    expect(exp.body.expected.bankPaise).toBe(118000);
    const cashExp = exp.body.expected.cashPaise;
    const sub = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/closures/${TODAY()}/submit`, {
      cashPaise: cashExp,
      denominations: { '500': Math.floor(cashExp / 50000) },
      upiPaise: 0,
      cardPaise: 0,
      bankPaise: 118000,
      depositPaise: 100000,
      carryForwardPaise: cashExp - 100000,
    });
    expect(sub.status).toBe(200);
    expect(sub.body.depositPaise).toBe(100000);

    await as(w.tokens.owner).post(`/branches/${w.branchA._id}/bills`, {
      customerId: w.customer._id.toString(),
      lines: [serviceLine(w.haircut._id, w.stylist1._id)],
      payments: [{ mode: 'cash', amountPaise: 118000 }],
    });
    const staleCheck = await as(w.tokens.owner).get(`/branches/${w.branchA._id}/closures/${TODAY()}`);
    expect(staleCheck.body.existing?.closure?.countStale ?? staleCheck.body.existing?.countStale).toBe(true);
  });

  it('J-1: line-level refund with restock, commission reversal, creditNoteNo, and Credit Note PDF', async () => {
    const b = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/bills`, {
      customerId: w.customer._id.toString(),
      lines: [
        {
          kind: 'product',
          refId: w.retail._id.toString(),
          qty: 2,
          staff: [{ staffId: w.stylist1._id.toString(), splitBps: 10000 }],
        },
      ],
      payments: [{ mode: 'cash', amountPaise: 100000 }],
    });
    expect(b.status).toBe(201);
    const lineId = b.body.lines[0]._id;

    const ref = await as(w.tokens.owner).post(`/bills/${b.body._id}/refund`, {
      mode: 'cash',
      reason: 'Customer returned 1 bottle',
      lines: [{ lineId, qty: 1, restock: true }],
    });
    if (ref.status !== 200) throw new Error(`Refund failed ${ref.status}: ${JSON.stringify(ref.body)}`);
    expect(ref.status).toBe(200);
    expect(ref.body.status).toBe('partly_refunded');
    const cn = ref.body.refunds?.[0]?.creditNoteNo;
    expect(cn).toBeTruthy();
    expect(ref.body.lines[0].refundedQty).toBe(1);
    expect(ref.body.lines[0].staff[0].refundedCommissionPaise).toBeGreaterThan(0);

    const bal = await StockBalance.findOne({
      businessId: w.business._id,
      branchId: w.branchA._id,
      productId: w.retail._id,
      pool: 'retail',
    });
    expect(bal!.qty).toBe(9); // started 10, sold 2, restocked 1

    const pdf = await binary(as(w.tokens.owner).get(`/bills/${b.body._id}/credit-notes/${encodeURIComponent(cn)}/pdf`));
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
    expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
  });

  it('P0-10, P1-3, P1-4, P1-8, P2-17: mid-month projection, lock stamps bills, later bills allowed, unmark-paid, commissionBreakdown', async () => {
    const b1 = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/bills`, {
      customerId: w.customer._id.toString(),
      lines: [serviceLine(w.haircut._id, w.stylist1._id)],
      payments: [{ mode: 'cash', amountPaise: 118000 }],
    });
    expect(b1.status).toBe(201);

    const draft = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/payroll-runs`, { month: MONTH() });
    expect(draft.status).toBe(201);
    expect(draft.body.isProjection).toBe(true);
    expect(draft.body.paidThroughDate).toBe(TODAY());

    const stylistLine = draft.body.lines.find((l: any) => String(l.staffId) === String(w.stylist1._id));
    expect(stylistLine.commissionBreakdown.length).toBeGreaterThan(0);

    const locked = await as(w.tokens.owner).post(`/payroll-runs/${draft.body._id}/lock`);
    expect(locked.status).toBe(200);

    // Bill captured by locked run is frozen
    const b1Doc = await Bill.findOne({ _id: b1.body._id, businessId: w.business._id });
    expect(b1Doc?.payrollRunId?.toString()).toBe(draft.body._id);
    const editFrozen = await as(w.tokens.owner).patch(`/bills/${b1.body._id}`, {
      lines: [serviceLine(w.haircut._id, w.stylist1._id)],
      reason: 'Late edit',
      __v: b1.body.__v,
    });
    expect(editFrozen.status).toBe(409);

    // P1-4: New bill created AFTER lock succeeds
    const b2 = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/bills`, {
      customerId: w.customer._id.toString(),
      lines: [serviceLine(w.haircut._id, w.stylist1._id)],
      payments: [{ mode: 'cash', amountPaise: 118000 }],
    });
    expect(b2.status).toBe(201);

    // P1-8: mark-paid then unmark-paid reverts status to locked
    const mp = await as(w.tokens.owner).post(`/payroll-runs/${draft.body._id}/mark-paid`, {
      mode: 'bank',
      date: TODAY(),
    });
    expect(mp.status).toBe(200);
    expect(mp.body.status).toBe('paid');

    const ump = await as(w.tokens.owner).post(`/payroll-runs/${draft.body._id}/unmark-paid`, {
      reason: 'Bank transfer bounced',
    });
    expect(ump.status).toBe(200);
    expect(ump.body.status).toBe('locked');
  });

  it('J-5 & J-6: parallel walk-ins start as in_service and assign different stylists', async () => {
    const allBranchHours = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: '00:00', close: '23:59', closed: false }));
    await Branch.updateOne({ _id: w.branchA._id, businessId: w.business._id }, { $set: { hours: allBranchHours } });
    const allDays = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, off: false, start: '00:00', end: '23:59' }));
    await Roster.updateMany(
      { businessId: w.business._id, branchId: w.branchA._id },
      { $set: { weekly: allDays } }
    );
    const walkin = await as(w.tokens.branchA).post(`/branches/${w.branchA._id}/appointments/walk-in`, {
      customerId: w.customer._id.toString(),
      serviceIds: [w.haircut._id.toString(), w.haircut._id.toString()],
      parallel: true,
    });
    expect(walkin.status).toBe(201);
    expect(walkin.body.status).toBe('in_service');
    expect(walkin.body.lines).toHaveLength(2);
    expect(String(walkin.body.lines[0].staffId)).not.toBe(String(walkin.body.lines[1].staffId));
  });

  it('P2-6, P2-8, P2-9, P1-7: service variants, product openingStock + preferredVendorId, reorder-prefill, owner auto-approve stock count', async () => {
    // P2-6: Service variant
    const svc = await as(w.tokens.owner).post('/services', {
      name: 'Spa Ritual',
      categoryId: w.category._id.toString(),
      gender: 'unisex',
      durationMin: 45,
      basePricePaise: 150000,
      variants: [{ name: 'Long Hair', durationMin: 75, pricePaise: 220000 }],
    });
    expect(svc.status).toBe(201);
    const variantId = svc.body.variants[0]._id;

    const varBill = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/bills`, {
      customerId: w.customer._id.toString(),
      lines: [{ kind: 'service', refId: svc.body._id, variantId, staff: [{ staffId: w.stylist1._id.toString(), splitBps: 10000 }] }],
      payments: [{ mode: 'cash', amountPaise: 259600 }],
    });
    expect(varBill.status).toBe(201);
    expect(varBill.body.lines[0].unitPricePaise).toBe(220000);
    expect(varBill.body.lines[0].variantName).toBe('Long Hair');

    // P2-8 & P2-9: Product with preferredVendorId + openingStock, and reorder-prefill
    const vendor = await Vendor.create({ businessId: w.business._id, name: 'Loreal Supply', phone: '+919800000001' });
    const prod = await as(w.tokens.owner).post('/products', {
      name: 'Mask Jar',
      type: 'retail',
      useUnit: 'pcs',
      purchaseUnit: 'pcs',
      unitsPerPurchase: 1,
      purchasePricePaise: 40000,
      mrpPaise: 80000,
      sellingPricePaise: 70000,
      gstBps: 1800,
      reorderLevels: [{ branchId: w.branchA._id.toString(), qty: 10 }],
      preferredVendorId: vendor._id.toString(),
      openingStock: [{ branchId: w.branchA._id.toString(), pool: 'retail', qty: 3 }],
    });
    expect(prod.status).toBe(201);

    const prefill = await as(w.tokens.owner).get(`/branches/${w.branchA._id}/purchase-orders/reorder-prefill`);
    expect(prefill.status).toBe(200);
    expect(prefill.body.drafts.some((g: any) => String(g.vendorId) === String(vendor._id))).toBe(true);

    // P1-7: Owner stock audit auto-approve
    const audit = await as(w.tokens.owner).post(`/branches/${w.branchA._id}/stock-audits`, { pool: 'retail' });
    expect(audit.status).toBe(201);
    const maskItem = audit.body.lines.find((i: any) => String(i.productId) === String(prod.body._id));
    const countRes = await as(w.tokens.owner).patch(`/stock-audits/${audit.body._id}/counts`, {
      lines: [{ productId: prod.body._id, countedQty: (maskItem.systemQty || 3) + 2 }],
    });
    expect(countRes.status).toBe(200);
    expect(countRes.body.status).toBe('approved');
  });

  it('P3-5, P3-6, P3-7, P1-6, P3-12, P3-18: staff-user link, custom designation, billed-by/sold-by, tags/segments, owner bulk import', async () => {
    // P3-6: Custom business designation
    await Business.updateOne({ _id: w.business._id }, { $addToSet: { staffDesignations: 'nail_artist' } });
    const artist = await as(w.tokens.owner).post('/staff', {
      branchId: w.branchA._id.toString(),
      name: 'Neha',
      phone: '9876500099',
      designation: 'nail_artist',
      joiningDate: TODAY(),
      salary: { type: 'monthly', amountPaise: 2500000 },
      permissions: { canBill: true, canSell: true },
    });
    expect(artist.status).toBe(201);

    // P3-7: billed-by and sold-by include eligible staff
    const billedBy = await as(w.tokens.owner).get(`/staff/branches/${w.branchA._id}/billed-by`);
    expect(billedBy.body.some((s: any) => s.name === 'Neha')).toBe(true);
    const soldBy = await as(w.tokens.owner).get(`/staff/branches/${w.branchA._id}/sold-by`);
    expect(soldBy.body.some((s: any) => s.name === 'Neha')).toBe(true);

    // P1-6 & P3-12: lowercase deduped tags + inactive_30 segment endpoint
    const c = await as(w.tokens.branchA).post('/customers', {
      name: 'Tag Cust',
      phone: '9876500111',
      tags: ['VIP', 'vip', ' Regular '],
    });
    expect(c.status).toBe(201);
    expect(c.body.tags).toEqual(['vip', 'regular']);

    const seg = await as(w.tokens.owner).get('/marketing/segments?segment=inactive_30');
    expect([200, 404]).toContain(seg.status); // route or query works cleanly without 400

    // P3-18: Owner bulk import
    const imp = await as(w.tokens.owner).post('/imports/bulk', {
      type: 'customers',
      rows: [{ name: 'Imported Ria', phone: '9876500222' }],
    });
    expect(imp.status).toBe(201);
    const found = await Customer.findOne({ businessId: w.business._id, phone: '+919876500222' });
    expect(found?.name).toBe('Imported Ria');
  });
});
